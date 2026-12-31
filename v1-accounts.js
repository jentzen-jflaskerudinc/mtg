/**
 * MTG Companion v1 — player accounts at /v1/api.
 *
 * A player signs up with a name and a PIN. The account remembers the commanders they have played and
 * their record (games, wins, per-commander results, recent games), so in later games they pick a saved
 * commander with one tap.
 *
 * Storage: one JSON document per player in Postgres (DATABASE_URL). Without DATABASE_URL everything is
 * kept in data/accounts.json — fine for local development, not for a host whose disk is wiped on deploy.
 */
const crypto = require('crypto');
const express = require('express');

const MAX_COMMANDERS = 40;
const MAX_HISTORY = 50;
const MAX_FRIENDS = 60;
const LOCK_AFTER = 5;               // wrong PINs before a name is locked
const LOCK_MS = 10 * 60 * 1000;

function makeStore() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    // no database: keep accounts in a file beside the server, so they survive a restart.
    // A host with a throwaway disk (Render without a database) still loses the file on every deploy.
    const fs = require('fs');
    const file = process.env.ACCOUNTS_FILE || require('path').join(__dirname, 'data', 'accounts.json');
    let m = new Map();
    try { m = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch {}
    console.warn('v1 accounts: DATABASE_URL is not set, accounts are kept in ' + file);
    let timer = null;
    const flush = () => {
      timer = null;
      try { fs.mkdirSync(require('path').dirname(file), { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(m))); fs.renameSync(file + '.tmp', file); }
      catch (e) { console.error('v1 accounts: could not write ' + file, e.message); }
    };
    const dirty = () => { if (!timer) timer = setTimeout(flush, 200); };
    return {
      persistent: false,
      get: async (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null),
      set: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); dirty(); },
      del: async (k) => { m.delete(k); dirty(); },
    };
  }
  const { Pool } = require('pg');
  const local = /localhost|127\.0\.0\.1/.test(url);
  const pool = new Pool({ connectionString: url, max: 4, ssl: local || /sslmode=disable/.test(url) ? false : { rejectUnauthorized: false } });
  const ready = pool.query('CREATE TABLE IF NOT EXISTS mtg_docs (key text PRIMARY KEY, val jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  ready.catch((e) => console.error('v1 accounts: could not prepare the database', e.message));
  return {
    persistent: true,
    get: async (k) => { await ready; const r = await pool.query('SELECT val FROM mtg_docs WHERE key = $1', [k]); return r.rows[0] ? r.rows[0].val : null; },
    set: async (k, v) => { await ready; await pool.query('INSERT INTO mtg_docs (key, val) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val, updated_at = now()', [k, JSON.stringify(v)]); },
    del: async (k) => { await ready; await pool.query('DELETE FROM mtg_docs WHERE key = $1', [k]); },
  };
}

const str = (s, max) => String(s == null ? '' : s).trim().slice(0, max);
const keyOf = (name) => str(name, 24).toLowerCase().replace(/\s+/g, ' ');
const httpsUrl = (u) => { const s = str(u, 400); return /^https:\/\//.test(s) ? s : ''; };
const pinHash = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const sameHex = (a, b) => { const x = Buffer.from(String(a), 'hex'), y = Buffer.from(String(b), 'hex'); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };

// what a device is allowed to see of an account
function pub(doc) {
  return {
    name: doc.name,
    key: keyOf(doc.name),
    icon: doc.icon || '',
    since: doc.created || 0,
    stats: doc.stats || { games: 0, wins: 0 },
    commanders: (doc.commanders || []).map((c) => ({ name: c.name, art: c.art || '', image: c.image || '', games: c.games || 0, wins: c.wins || 0 })),
    history: (doc.history || []).slice(0, 30),
  };
}

function createAccounts(store = makeStore()) {
  const fails = new Map(); // account key -> { n, until }

  const load = (key) => store.get('p:' + key);
  const save = (doc) => store.set('p:' + keyOf(doc.name), doc);

  function locked(key) {
    const f = fails.get(key);
    return !!f && f.n >= LOCK_AFTER && f.until > Date.now();
  }
  function miss(key) {
    const f = fails.get(key);
    const live = f && f.until > Date.now() ? f : { n: 0, until: 0 };
    fails.set(key, { n: live.n + 1, until: Date.now() + LOCK_MS });
    if (fails.size > 5000) fails.clear();
  }

  // what anyone may see of another player: name, icon, record and their most played commander
  function card(doc, mine) {
    const top = (doc.commanders || []).slice().sort((a, b) => (b.games || 0) - (a.games || 0))[0];
    return {
      key: keyOf(doc.name), name: doc.name, icon: doc.icon || '', stats: doc.stats || { games: 0, wins: 0 },
      top: top ? { name: top.name, art: top.art || '', games: top.games || 0, wins: top.wins || 0 } : null,
      mutual: !!mine && (doc.friends || []).includes(mine),
    };
  }
  // the signed-in player's own view: their record plus their friends and the people they have played with
  async function view(doc) {
    const me = keyOf(doc.name);
    const out = pub(doc);
    out.friends = [];
    for (const k of (doc.friends || []).slice(0, MAX_FRIENDS)) { const f = await load(k); if (f) out.friends.push(card(f, me)); }
    const seen = new Map();
    for (const h of doc.history || []) for (const k of h.with || []) if (k !== me && !(doc.friends || []).includes(k)) seen.set(k, (seen.get(k) || 0) + 1);
    out.playedWith = [];
    for (const [k, n] of [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) { const f = await load(k); if (f) out.playedWith.push({ ...card(f, me), games: n }); }
    return out;
  }

  async function session(key) {
    const token = crypto.randomBytes(24).toString('hex');
    await store.set('s:' + token, { key, at: Date.now() });
    return token;
  }
  async function auth(req) {
    const m = /^Bearer ([a-f0-9]{48})$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const s = await store.get('s:' + m[1]);
    if (!s) return null;
    const doc = await load(s.key);
    return doc ? { doc, token: m[1] } : null;
  }

  function touchCommander(doc, c) {
    const name = str(c && c.name, 100);
    if (!name) return null;
    doc.commanders = doc.commanders || [];
    let e = doc.commanders.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!e) { e = { name, art: '', image: '', games: 0, wins: 0 }; doc.commanders.push(e); }
    if (httpsUrl(c.art)) e.art = httpsUrl(c.art);
    if (httpsUrl(c.image)) e.image = httpsUrl(c.image);
    e.last = Date.now();
    doc.commanders.sort((a, b) => (b.last || 0) - (a.last || 0)); // most recently played first
    doc.commanders = doc.commanders.slice(0, MAX_COMMANDERS);
    return e;
  }

  // Add a finished game to the record of every signed-in player at the table. Returns how many were updated.
  async function record(game, winner) {
    const seats = (game && game.seats) || [];
    if (!Number.isInteger(winner) || winner < 0 || winner >= seats.length) return 0;
    const at = Date.now();
    const began = Number(game.startedAt) || 0;
    const mins = began > 0 && at > began ? Math.min(600, Math.max(1, Math.round((at - began) / 60000))) : 0;
    const table = seats.map((s, i) => str(s.name, 24) || 'Player ' + (i + 1));
    const accts = [...new Set(seats.map((s) => keyOf(s.acct)).filter(Boolean))];
    let n = 0;
    const done = new Set();
    for (let i = 0; i < seats.length; i++) {
      const key = keyOf(seats[i].acct);
      if (!key || done.has(key)) continue;
      done.add(key);
      const doc = await load(key);
      if (!doc) continue;
      const won = i === winner;
      doc.stats = doc.stats || { games: 0, wins: 0 };
      doc.stats.games++;
      if (won) doc.stats.wins++;
      const c = (seats[i].cmdrs || [])[0];
      const e = c ? touchCommander(doc, c) : null;
      if (e) { e.games = (e.games || 0) + 1; if (won) e.wins = (e.wins || 0) + 1; }
      doc.history = [{ at, won, commander: e ? e.name : '', players: seats.length, winner: table[winner], life: Number(seats[i].life) || 0, mins, table, with: accts.filter((k) => k !== key) }].concat(doc.history || []).slice(0, MAX_HISTORY);
      await save(doc);
      n++;
    }
    return n;
  }

  const router = express.Router();
  router.use(express.json({ limit: '8kb' }));
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error('v1 accounts failed', e.message); res.status(500).json({ error: 'Something went wrong, try again' }); });

  const creds = (req) => {
    const name = str(req.body && req.body.name, 24).replace(/\s+/g, ' ');
    const pin = String((req.body && req.body.pin) || '');
    if (name.length < 2) return { error: 'Names need at least 2 characters' };
    if (!/^\d{4,8}$/.test(pin)) return { error: 'The PIN is 4 to 8 digits' };
    return { name, pin, key: keyOf(name) };
  };

  router.post('/register', wrap(async (req, res) => {
    const c = creds(req);
    if (c.error) return res.status(400).json({ error: c.error });
    if (await load(c.key)) return res.status(409).json({ error: 'That name is taken. Sign in instead, or pick another name' });
    const salt = crypto.randomBytes(16).toString('hex');
    const doc = { name: c.name, salt, pin: pinHash(c.pin, salt), created: Date.now(), stats: { games: 0, wins: 0 }, commanders: [], history: [] };
    await save(doc);
    res.json({ token: await session(c.key), player: await view(doc) });
  }));

  // ---- Sign in with Google ----
  // Off until GOOGLE_CLIENT_ID is set. The browser gets a signed ID token from Google; Google confirms it here.
  // Only Google's account id is stored (to recognise the player next time), never the email address.
  const GOOGLE = process.env.GOOGLE_CLIENT_ID || '';
  router.get('/config', (_, res) => res.json({ googleClientId: GOOGLE }));

  async function googleIdentity(credential) {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    if (!r.ok) return null;
    const t = await r.json();
    const issOk = t.iss === 'accounts.google.com' || t.iss === 'https://accounts.google.com';
    if (!issOk || t.aud !== GOOGLE || !t.sub || !(Number(t.exp) * 1000 > Date.now())) return null;
    return { sub: String(t.sub), name: str(t.given_name || t.name || 'Player', 20).replace(/[^\p{L}\p{N} '-]/gu, '').trim() || 'Player' };
  }

  router.post('/google', wrap(async (req, res) => {
    if (!GOOGLE) return res.status(503).json({ error: 'Google sign-in is not set up on this server yet' });
    const credential = String((req.body && req.body.credential) || '');
    if (credential.length < 100 || credential.length > 4096) return res.status(400).json({ error: 'Google sign-in did not finish, try again' });
    const who = await googleIdentity(credential);
    if (!who) return res.status(401).json({ error: 'Google could not confirm that sign-in' });
    const link = await store.get('g:' + who.sub);
    let doc = link ? await load(link.key) : null;
    if (!doc) {
      // first time: make a player with their Google first name, adding a number if the name is taken
      let name = who.name.length < 2 ? who.name + ' Player' : who.name;
      for (let n = 2; await load(keyOf(name)); n++) name = (who.name + ' ' + n).slice(0, 24);
      doc = { name, google: who.sub, created: Date.now(), stats: { games: 0, wins: 0 }, commanders: [], history: [] };
      await save(doc);
      await store.set('g:' + who.sub, { key: keyOf(name) });
    }
    res.json({ token: await session(keyOf(doc.name)), player: await view(doc) });
  }));

  router.post('/login', wrap(async (req, res) => {
    const c = creds(req);
    if (c.error) return res.status(400).json({ error: c.error });
    if (locked(c.key)) return res.status(429).json({ error: 'Too many wrong PINs. Try again in 10 minutes' });
    const doc = await load(c.key);
    if (!doc || !doc.pin || !sameHex(doc.pin, pinHash(c.pin, doc.salt))) { miss(c.key); return res.status(401).json({ error: 'Wrong name or PIN' }); }
    fails.delete(c.key);
    res.json({ token: await session(c.key), player: await view(doc) });
  }));

  router.get('/me', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    res.json({ player: await view(a.doc) });
  }));

  router.post('/commander', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    if (!touchCommander(a.doc, req.body && req.body.cmdr)) return res.status(400).json({ error: 'No commander name' });
    await save(a.doc);
    res.json({ player: await view(a.doc) });
  }));

  router.post('/commander/remove', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    const name = str(req.body && req.body.name, 100).toLowerCase();
    a.doc.commanders = (a.doc.commanders || []).filter((x) => x.name.toLowerCase() !== name);
    await save(a.doc);
    res.json({ player: await view(a.doc) });
  }));

  router.post('/icon', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    a.doc.icon = str(req.body && req.body.icon, 16).replace(/[<>&"']/g, '');
    await save(a.doc);
    res.json({ player: await view(a.doc) });
  }));

  router.post('/friend', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    const key = keyOf(req.body && req.body.name), me = keyOf(a.doc.name);
    if (!key || key === me) return res.status(400).json({ error: "Type a friend's player name" });
    if (!(await load(key))) return res.status(404).json({ error: 'No player has that name' });
    a.doc.friends = (a.doc.friends || []).filter((k) => k !== key).concat([key]);
    if (a.doc.friends.length > MAX_FRIENDS) return res.status(400).json({ error: 'That is the most friends an account can have' });
    await save(a.doc);
    res.json({ player: await view(a.doc) });
  }));

  router.post('/friend/remove', wrap(async (req, res) => {
    const a = await auth(req);
    if (!a) return res.status(401).json({ error: 'Sign in again' });
    const key = keyOf(req.body && req.body.name);
    a.doc.friends = (a.doc.friends || []).filter((k) => k !== key);
    await save(a.doc);
    res.json({ player: await view(a.doc) });
  }));

  router.post('/logout', wrap(async (req, res) => {
    const a = await auth(req);
    if (a) await store.del('s:' + a.token);
    res.json({ ok: true });
  }));

  return { router, record, persistent: store.persistent };
}

module.exports = { createAccounts };
