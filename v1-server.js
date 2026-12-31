/**
 * MTG Companion v1 — game rooms over WebSocket at /v1/ws.
 *
 * Every game has a 6-character code. Two kinds of room:
 *   local  — the tablet runs the game (works offline) and pushes its state here so a TV can mirror it.
 *   hosted — the server runs the game with the shared engine; phones join a seat, others spectate.
 * A TV on /v1/tv registers a short TV code; a tablet paired with that code can send its game there.
 * The legacy app (/, /tv, /tv2, /tablet) is untouched and keeps its own socket.
 */
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const MTG = require('./public/v1/game.js');

const ROOM_IDLE_MS = 12 * 60 * 60 * 1000; // drop rooms nobody has touched for 12h
const MAX_ROOMS = 500;

function attachV1(server, accounts) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const rooms = new Map(); // code -> { code, mode, game, password, hostToken, clients:Set, touched }

  const tvs = new Map(); // TV code -> { id, secret, sockets:Set, cast: room code being shown or '' , touched }
  const MAX_TVS = 2000;

  const now = () => Date.now();
  const send = (ws, o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
  const hash = (pw) => crypto.createHash('sha256').update(String(pw)).digest('hex');
  const same = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  // what clients see: no tokens or passwords, owner ids reduced to "taken"
  function view(room) {
    const g = room.game;
    return {
      ...g,
      code: room.code,
      seats: g.seats.map((s) => ({ ...s, owner: s.owner ? true : null, connected: !!s.owner && seatOnline(room, s.owner) })),
    };
  }
  const seatOnline = (room, owner) => [...room.clients].some((c) => c.clientId === owner && c.readyState === WebSocket.OPEN);

  function broadcast(room) {
    const g = view(room);
    for (const c of room.clients) send(c, { t: 'state', game: g, seat: c.role === 'player' ? c.seat : undefined, now: now(), ack: c.ackN || 0 });
  }

  function freeCode(wanted) {
    const ok = (c) => /^[A-Z0-9]{6}$/.test(c) && !rooms.has(c);
    if (wanted && ok(String(wanted).toUpperCase())) return String(wanted).toUpperCase();
    for (let i = 0; i < 50; i++) { const c = MTG.makeCode(() => crypto.randomInt(1e9) / 1e9); if (ok(c)) return c; }
    return null;
  }

  // put a registered TV's sockets into a room, no password needed: the host sent the game there
  function showOnTv(tv, room) {
    tv.cast = room.code;
    tv.touched = now();
    for (const c of tv.sockets) {
      enter(c, room, 'tv', -1);
      send(c, { t: 'show', game: view(room), now: now() });
    }
  }
  function freeTvId() {
    for (let i = 0; i < 200; i++) {
      let c = '';
      for (let k = 0; k < 4; k++) c += MTG.CODE_CHARS[crypto.randomInt(MTG.CODE_CHARS.length)];
      if (!tvs.has(c)) return c;
    }
    return null;
  }

  function leave(ws) {
    const room = ws.room;
    if (!room) return;
    room.clients.delete(ws);
    ws.room = null;
    broadcast(room);
  }

  function enter(ws, room, role, seat) {
    if (ws.room && ws.room !== room) leave(ws);
    ws.room = room;
    ws.role = role;
    ws.seat = seat;
    room.clients.add(ws);
    room.touched = now();
  }

  function canAct(ws, a) {
    const room = ws.room;
    if (!room || room.mode !== 'hosted') return false;
    if (ws.role === 'host') return true;
    if (ws.role !== 'player' || ws.seat < 0) return false;
    // seated players run the table like the tablet does; only the host resets or changes the timer
    return !['reset', 'timer', 'swap', 'arrange'].includes(a.type);
  }

  function onMessage(ws, m) {
    switch (m.t) {
      case 'create': {
        if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'error', error: 'Server is full, try again later' });
        const mode = m.mode === 'hosted' ? 'hosted' : 'local';
        const code = freeCode(m.game && m.game.code);
        if (!code) return send(ws, { t: 'error', error: 'Could not make a code' });
        let game;
        if (mode === 'local') {
          game = MTG.sanitize(m.game);
          if (!game) return send(ws, { t: 'error', error: 'Bad game' });
        } else {
          const src = m.game || {};
          game = MTG.newGame(src.settings, { mode: 'hosted', code, locked: !!m.password, spectators: src.spectators !== false });
        }
        game.code = code;
        game.mode = mode;
        const password = mode === 'hosted' && m.password ? hash(String(m.password).slice(0, 64)) : '';
        game.locked = !!password;
        const room = { code, mode, game, password, hostToken: crypto.randomBytes(18).toString('hex'), clients: new Set(), touched: now() };
        rooms.set(code, room);
        enter(ws, room, 'host', -1);
        send(ws, { t: 'created', code, hostToken: room.hostToken, game: view(room), now: now() });
        return;
      }
      case 'host': {
        const room = rooms.get(String(m.code || '').toUpperCase());
        if (!room || !same(room.hostToken, m.hostToken || '')) return send(ws, { t: 'kicked', error: 'That game has ended' });
        enter(ws, room, 'host', -1);
        send(ws, { t: 'state', game: view(room), now: now() });
        return;
      }
      case 'tv': {
        // a TV page announcing itself; it keeps the same code across reloads by sending back its id + secret
        let id = String(m.id || '').toUpperCase(), secret = String(m.secret || '').slice(0, 80);
        let tv = /^[A-Z0-9]{4}$/.test(id) && secret.length >= 16 ? tvs.get(id) : null;
        if (tv && !same(tv.secret, secret)) { tv = null; id = ''; } // someone else holds that code
        if (!tv) {
          if (!/^[A-Z0-9]{4}$/.test(id) || secret.length < 16 || tvs.has(id)) {
            if (tvs.size >= MAX_TVS) return send(ws, { t: 'error', error: 'Server is full, try again later' });
            id = freeTvId();
            if (!id) return send(ws, { t: 'error', error: 'Could not make a TV code' });
            secret = crypto.randomBytes(18).toString('hex');
          }
          tv = { id, secret, sockets: new Set(), cast: '', touched: now() };
          tvs.set(id, tv);
        }
        if (ws.tv && ws.tv !== tv) ws.tv.sockets.delete(ws);
        ws.tv = tv;
        tv.sockets.add(ws);
        tv.touched = now();
        send(ws, { t: 'tv', id: tv.id, secret: tv.secret });
        // back after a reload or a dropped connection: carry on showing the game it was sent
        const room = tv.cast && rooms.get(tv.cast);
        if (room) showOnTv(tv, room); else tv.cast = '';
        return;
      }
      case 'tvpeek': {
        const tv = tvs.get(String(m.tv || '').toUpperCase());
        return send(ws, { t: 'tvpeek', online: !!tv && [...tv.sockets].some((c) => c.readyState === WebSocket.OPEN) });
      }
      case 'cast': {
        // the tablet (host) sends its game to a paired TV, or takes it off again
        const room = ws.room;
        if (!room || ws.role !== 'host') return send(ws, { t: 'cast', ok: false, error: 'Start a game first' });
        const tv = tvs.get(String(m.tv || '').toUpperCase());
        const online = !!tv && [...tv.sockets].some((c) => c.readyState === WebSocket.OPEN);
        if (m.stop) {
          if (tv && tv.cast === room.code) {
            tv.cast = '';
            for (const c of tv.sockets) if (c.room === room) { send(c, { t: 'kicked', error: 'Taken off the TV' }); leave(c); }
          }
          return send(ws, { t: 'cast', ok: true, stopped: true });
        }
        if (!online) return send(ws, { t: 'cast', ok: false, error: 'That TV is not on the TV page' });
        showOnTv(tv, room);
        broadcast(room);
        return send(ws, { t: 'cast', ok: true });
      }
      case 'peek': {
        const room = rooms.get(String(m.code || '').toUpperCase());
        if (!room) return send(ws, { t: 'peek', exists: false });
        const g = room.game;
        return send(ws, {
          t: 'peek', exists: true, mode: room.mode, locked: !!room.password, spectators: g.spectators,
          players: g.seats.length, open: room.mode === 'hosted' ? g.seats.filter((s) => !s.owner).length : 0,
        });
      }
      case 'join': {
        const room = rooms.get(String(m.code || '').toUpperCase());
        if (!room) return send(ws, { t: 'error', error: 'No game with that code' });
        if (room.password && !same(room.password, hash(String(m.password || '').slice(0, 64)))) {
          return send(ws, { t: 'error', error: m.password ? 'Wrong password' : 'This game needs a password' });
        }
        const clientId = String(m.clientId || '').slice(0, 40) || crypto.randomUUID();
        ws.clientId = clientId;
        const g = room.game;
        let role = m.as === 'tv' ? 'tv' : m.as === 'spectator' ? 'spectator' : 'player';
        if (room.mode === 'local' && role === 'player') return send(ws, { t: 'error', error: 'This is a local game, you can only watch it' });
        if (role === 'spectator' && !g.spectators) return send(ws, { t: 'error', error: 'The host turned spectators off' });
        let seat = -1;
        if (role === 'player') {
          // players pick their own seat after joining ('sit'); a refresh reclaims the one they had
          seat = g.seats.findIndex((s) => s.owner === clientId);
          if (seat === -1 && !g.seats.some((s) => !s.owner)) return send(ws, { t: 'error', error: 'Game is full' });
        }
        enter(ws, room, role, seat);
        send(ws, { t: 'joined', role, seat, game: view(room), now: now() });
        broadcast(room);
        return;
      }
      case 'sit': {
        const room = ws.room;
        if (!room || room.mode !== 'hosted' || ws.role !== 'player') return;
        const k = Number(m.seat);
        let seats = room.game.seats;
        if (!Number.isInteger(k) || k < 0 || k >= seats.length) return;
        if (seats[k].owner && seats[k].owner !== ws.clientId) return send(ws, { t: 'error', error: 'Someone already sat there' });
        const from = seats.findIndex((s) => s.owner === ws.clientId);
        if (from === k) return send(ws, { t: 'sat', seat: k });
        if (from >= 0) {
          // moving chairs: everything about this player (life, commanders, counters, damage) comes along
          const moved = MTG.apply(room.game, { type: 'swap', seat: from, to: k }, now());
          if (moved) room.game = moved;
        } else {
          seats[k].owner = ws.clientId;
        }
        for (const c of room.clients) if (c.clientId === ws.clientId && c.role === 'player') c.seat = k;
        room.touched = now();
        send(ws, { t: 'sat', seat: k });
        broadcast(room);
        return;
      }
      case 'act': {
        const a = m.a;
        // ack: the last action of this client the server has seen. Clients show their own taps at once and
        // use this to know which of them the state already includes.
        if (Number.isInteger(m.n) && m.n > (ws.ackN || 0)) ws.ackN = m.n;
        const refuse = () => { if (ws.room) send(ws, { t: 'state', game: view(ws.room), seat: ws.role === 'player' ? ws.seat : undefined, now: now(), ack: ws.ackN || 0 }); };
        if (!a || typeof a !== 'object' || !canAct(ws, a)) return refuse();
        const next = MTG.apply(ws.room.game, a, now());
        if (!next) return refuse();
        // engine never touches ownership; keep the server's copy authoritative
        if (a.type === 'swap') {
          // the host moved two chairs: each player keeps their own seat, so ownership travels with it
          const x = ws.room.game.seats[a.seat].owner, y = ws.room.game.seats[a.to].owner;
          next.seats.forEach((s, i) => { s.owner = i === a.seat ? y : i === a.to ? x : ws.room.game.seats[i].owner; });
          for (const c of ws.room.clients) {
            if (c.role !== 'player') continue;
            const k = next.seats.findIndex((s) => s.owner === c.clientId);
            if (k >= 0 && k !== c.seat) { c.seat = k; send(c, { t: 'sat', seat: k }); }
          }
        } else if (a.type === 'arrange') {
          // the host re-seated the table: every player keeps their own seat wherever it went
          next.seats.forEach((s, k) => { s.owner = ws.room.game.seats[a.order[k]].owner; });
          for (const c of ws.room.clients) {
            if (c.role !== 'player') continue;
            const k = next.seats.findIndex((s) => s.owner === c.clientId);
            if (k >= 0 && k !== c.seat) { c.seat = k; send(c, { t: 'sat', seat: k }); }
          }
        } else {
          next.seats.forEach((s, i) => { s.owner = ws.room.game.seats[i].owner; });
        }
        ws.room.game = next;
        ws.room.touched = now();
        broadcast(ws.room);
        return;
      }
      case 'sync': {
        const room = ws.room;
        if (!room || ws.role !== 'host' || room.mode !== 'local') return;
        const g = MTG.sanitize(m.game);
        if (!g) return;
        g.code = room.code;
        room.game = g;
        room.touched = now();
        broadcast(room);
        return;
      }
      case 'room': {
        const room = ws.room;
        if (!room || ws.role !== 'host' || room.mode !== 'hosted') return;
        if (m.locked === false) room.password = '';
        if (m.locked === true && m.password) room.password = hash(String(m.password).slice(0, 64));
        if (typeof m.spectators === 'boolean') room.game.spectators = m.spectators;
        room.game.locked = !!room.password;
        if (!room.game.spectators) for (const c of room.clients) if (c.role === 'spectator') { send(c, { t: 'kicked', error: 'The host turned spectators off' }); leave(c); }
        broadcast(room);
        return;
      }
      case 'record': {
        // the table's device saves a finished game to the stats of every signed-in player in it
        const room = ws.room;
        if (!room || ws.role !== 'host') return send(ws, { t: 'recorded', ok: false, error: 'Only the table can save the game' });
        if (!accounts) return send(ws, { t: 'recorded', ok: false, error: 'Player accounts are not set up' });
        if (room.recorded === room.game.startedAt) return send(ws, { t: 'recorded', ok: false, error: 'This game is already saved' });
        const stamp = room.game.startedAt;
        room.recorded = stamp;
        accounts.record(room.game, Number(m.winner)).then(
          (n) => send(ws, { t: 'recorded', ok: true, players: n }),
          (e) => { console.error('v1 record failed', e.message); if (room.recorded === stamp) room.recorded = 0; send(ws, { t: 'recorded', ok: false, error: 'Could not save the game' }); },
        );
        return;
      }
      case 'leave': {
        const room = ws.room;
        if (room && ws.role === 'player') room.game.seats.forEach((s) => { if (s.owner === ws.clientId) s.owner = null; });
        if (ws.tv && room && ws.tv.cast === room.code) ws.tv.cast = ''; // the TV backed out on purpose
        leave(ws);
        return;
      }
      case 'end': {
        const room = ws.room;
        if (!room || ws.role !== 'host') return;
        for (const c of room.clients) if (c !== ws) send(c, { t: 'kicked', error: 'The host ended the game' });
        for (const c of [...room.clients]) { c.room = null; }
        rooms.delete(room.code);
        return;
      }
    }
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object') return;
      try { onMessage(ws, m); } catch (e) { console.error('v1 message failed', e); }
    });
    ws.on('close', () => { if (ws.tv) ws.tv.sockets.delete(ws); leave(ws); });
  });

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
    const cutoff = now() - ROOM_IDLE_MS;
    for (const [code, room] of rooms) if (room.clients.size === 0 && room.touched < cutoff) rooms.delete(code);
    for (const [id, tv] of tvs) if (tv.sockets.size === 0 && tv.touched < cutoff) tvs.delete(id);
  }, 30000);
  wss.on('close', () => clearInterval(beat));

  return { wss, rooms };
}

module.exports = { attachV1 };
