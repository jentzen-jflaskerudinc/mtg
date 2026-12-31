/* v1 rooms end-to-end. Run: node test-v1.js (server must be running on :3000) */
const WebSocket = require('ws');
const MTG = require('./public/v1/game.js');
const URL = 'ws://localhost:3000/v1/ws';

let pass = 0, fail = 0;
function check(name, cond) { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const ws = new WebSocket(URL);
  const c = { ws, msgs: [], game: null, seat: undefined };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    c.msgs.push(m);
    if (m.game) c.game = m.game;
    if (typeof m.seat === 'number') c.seat = m.seat;
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.last = (t) => [...c.msgs].reverse().find((m) => m.t === t);
  return new Promise((res) => ws.on('open', () => res(c)));
}

(async () => {
  // ---- engine ----
  let g = MTG.newGame({ players: 3, life: 40 });
  g = MTG.apply(g, { type: 'cmd', seat: 1, from: 0, d: 7 });
  check('engine: commander damage also costs life', g.seats[1].life === 33 && g.seats[1].cmd[0] === 7);
  g = MTG.apply(g, { type: 'flag', seat: 2, key: 'monarch' });
  g = MTG.apply(g, { type: 'flag', seat: 0, key: 'monarch' });
  check('engine: monarch moves, only one holder', g.monarch === 0);
  g = MTG.apply(g, { type: 'concede', seat: 1, out: true });
  g = MTG.apply(g, { type: 'endTurn' });
  check('engine: end turn skips conceded seat', g.active === 2);
  g = MTG.apply(g, { type: 'endTurn' });
  check('engine: wrapping adds a round', g.active === 0 && g.round === 2);
  check('engine: rejects unknown counter', MTG.apply(g, { type: 'ctr', seat: 0, key: 'nope', d: 1 }) === null);
  g = MTG.apply(g, { type: 'reset' });
  check('engine: reset restores life and keeps names', g.seats.every((s) => s.life === 40 && !s.out));

  // ---- hosted game ----
  const host = await client();
  host.send({ t: 'create', mode: 'hosted', game: MTG.newGame({ players: 2, life: 30 }, { mode: 'hosted', code: 'TEST22' }), password: 'dragon' });
  await sleep(120);
  const created = host.last('created');
  check('host creates a game with the requested code', created && created.code === 'TEST22' && created.hostToken);
  check('hosted game uses setup life', created.game.seats[0].life === 30 && created.game.locked === true);
  check('password never sent to clients', !JSON.stringify(created.game).includes('dragon'));

  const phone = await client();
  phone.send({ t: 'peek', code: 'test22' });
  await sleep(80);
  const pk = phone.last('peek');
  check('peek sees the locked game and two open seats', pk.exists && pk.locked && pk.open === 2);
  phone.send({ t: 'join', code: 'TEST22', password: 'nope', as: 'player', clientId: 'p1' });
  await sleep(80);
  check('wrong password rejected', phone.last('error') && /Wrong password/.test(phone.last('error').error));
  phone.send({ t: 'join', code: 'TEST22', password: 'dragon', as: 'player', clientId: 'p1' });
  await sleep(100);
  check('right password joins without a seat yet', phone.last('joined') && phone.last('joined').seat === -1);
  phone.send({ t: 'act', a: { type: 'life', seat: 1, d: -1 } });
  await sleep(80);
  check("seatless phone can't change anything", host.game.seats[1].life === 30);
  phone.send({ t: 'sit', seat: 1 });
  await sleep(100);
  check('phone picks seat 1', phone.last('sat') && phone.last('sat').seat === 1 && host.game.seats[1].owner === true);
  phone.send({ t: 'sit', seat: 0 });
  await sleep(100);
  check('phone moves to seat 0 and frees seat 1', phone.seat === 0 && host.game.seats[0].owner === true && host.game.seats[1].owner === null);
  phone.send({ t: 'act', a: { type: 'name', seat: 0, name: 'Jentzen' } });
  phone.send({ t: 'act', a: { type: 'addCmdr', seat: 0, cmdr: { name: 'Atraxa' } } });
  phone.send({ t: 'act', a: { type: 'life', seat: 0, d: -2 } });
  await sleep(100);
  phone.send({ t: 'sit', seat: 1 });
  await sleep(100);
  const s1 = host.game.seats[1];
  check('moving takes name, commander and life along', s1.name === 'Jentzen' && s1.cmdrs[0].name === 'Atraxa' && s1.life === 28 && host.game.seats[0].name === '' && host.game.seats[0].life === 30);
  phone.send({ t: 'sit', seat: 0 });
  await sleep(100);
  host.send({ t: 'act', a: { type: 'life', seat: 0, d: 2 } });
  await sleep(80);

  phone.send({ t: 'act', a: { type: 'life', seat: 0, d: -4 } });
  await sleep(100);
  check('phone changes its own life, host sees it', host.game.seats[0].life === 26);
  phone.send({ t: 'act', a: { type: 'life', seat: 1, d: -10 } });
  await sleep(100);
  check('seated phone can change another seat, like the tablet', host.game.seats[1].life === 20);
  host.send({ t: 'act', a: { type: 'life', seat: 1, d: 10 } });
  await sleep(80);
  phone.send({ t: 'act', a: { type: 'reset' } });
  await sleep(80);
  check("phone can't reset the game", host.game.seats[0].life === 26);
  const a0 = host.game.active;
  phone.send({ t: 'act', a: { type: 'endTurn' } });
  await sleep(100);
  check('phone ends the turn', host.game.active === 1 - a0);
  phone.send({ t: 'act', a: { type: 'endTurn' } });
  await sleep(100);
  check('any seated phone can press End Turn again', host.game.active === a0);
  host.send({ t: 'act', a: { type: 'life', seat: 1, d: -3 } });
  await sleep(100);
  check('host controls any seat', phone.game.seats[1].life === 27);

  const tv = await client();
  tv.send({ t: 'join', code: 'TEST22', password: 'dragon', as: 'tv', clientId: 'tv1' });
  await sleep(100);
  check('TV joins and sees state', tv.last('joined') && tv.game.seats[0].life === 26);

  const spec = await client();
  spec.send({ t: 'join', code: 'TEST22', password: 'dragon', as: 'spectator', clientId: 's1' });
  await sleep(100);
  check('spectator joins', spec.last('joined') && spec.last('joined').role === 'spectator');
  host.send({ t: 'room', spectators: false });
  await sleep(100);
  check('turning spectators off removes them', spec.last('kicked') && host.game.spectators === false);
  check('TV stays when spectators are off', tv.game.spectators === false);

  // reconnect reclaims the same seat
  phone.ws.close();
  await sleep(100);
  const phone2 = await client();
  phone2.send({ t: 'join', code: 'TEST22', password: 'dragon', as: 'player', clientId: 'p1' });
  await sleep(100);
  check('rejoining phone gets its seat back', phone2.last('joined') && phone2.last('joined').seat === 0);
  const other = await client();
  other.send({ t: 'join', code: 'TEST22', password: 'dragon', as: 'player', clientId: 'p2' });
  await sleep(80);
  other.send({ t: 'sit', seat: 0 });
  await sleep(80);
  check("can't take a seat someone is in", other.last('error') && /already/.test(other.last('error').error));

  host.send({ t: 'end' });
  await sleep(100);
  check('ending the game tells everyone', phone2.last('kicked') && tv.last('kicked'));

  // ---- local game mirrored to a TV ----
  const tab = await client();
  const lg = MTG.newGame({ players: 4 }, { mode: 'local' });
  tab.send({ t: 'create', mode: 'local', game: lg });
  await sleep(100);
  const lc = tab.last('created');
  check('local game gets a TV code', lc && /^[A-Z0-9]{6}$/.test(lc.code));
  const tv2 = await client();
  tv2.send({ t: 'join', code: lc.code, as: 'tv', clientId: 'tv2' });
  await sleep(100);
  const lg2 = MTG.apply(lg, { type: 'life', seat: 3, d: -7 });
  tab.send({ t: 'sync', game: lg2 });
  await sleep(100);
  check('TV mirrors the tablet', tv2.game && tv2.game.seats[3].life === 33);
  tv2.send({ t: 'sync', game: MTG.apply(lg2, { type: 'life', seat: 0, d: -20 }) });
  await sleep(100);
  check("TV can't push state", tv2.game.seats[0].life === 40);
  const ph = await client();
  ph.send({ t: 'join', code: lc.code, as: 'player', clientId: 'p9' });
  await sleep(80);
  check("phones can't take seats in a local game", ph.last('error'));

  // ---- paired TV ----
  const set1 = await client();
  set1.send({ t: 'tv' });
  await sleep(80);
  const reg = set1.last('tv');
  check('TV page gets a 4-character TV code', reg && /^[A-Z0-9]{4}$/.test(reg.id) && reg.secret);
  const tablet = await client();
  tablet.send({ t: 'cast', tv: reg.id });
  await sleep(80);
  check("can't send to a TV without a game", tablet.last('cast') && tablet.last('cast').ok === false);
  tablet.send({ t: 'create', mode: 'hosted', game: MTG.newGame({ players: 2 }, { mode: 'hosted' }), password: 'secret' });
  await sleep(100);
  tablet.send({ t: 'cast', tv: 'ZZZ9' });
  await sleep(80);
  check('sending to an unknown TV fails', tablet.last('cast').ok === false);
  tablet.send({ t: 'cast', tv: reg.id });
  await sleep(100);
  check('paired TV is sent the game, password or not', tablet.last('cast').ok === true && set1.last('show') && set1.last('show').game.code === tablet.last('created').code);
  tablet.send({ t: 'act', a: { type: 'life', seat: 0, d: -7 } });
  await sleep(100);
  check('TV follows the game it was sent', set1.game.seats[0].life === 33);
  set1.send({ t: 'act', a: { type: 'life', seat: 0, d: -7 } });
  await sleep(80);
  check("TV can't change the game", tablet.game.seats[0].life === 33);
  set1.ws.close();
  await sleep(80);
  const set2 = await client();
  set2.send({ t: 'tv', id: reg.id, secret: reg.secret });
  await sleep(100);
  check('TV keeps its code and its game after a reload', set2.last('tv').id === reg.id && set2.last('show') && set2.last('show').game.seats[0].life === 33);
  const thief = await client();
  thief.send({ t: 'tv', id: reg.id, secret: 'not-the-right-secret-at-all' });
  await sleep(80);
  check("another device can't take over a TV code", thief.last('tv') && thief.last('tv').id !== reg.id);
  tablet.send({ t: 'cast', tv: reg.id, stop: true });
  await sleep(80);
  check('host can take the game off the TV', !!set2.last('kicked'));

  // ---- player accounts ----
  const API = 'http://localhost:3000/v1/api/';
  const post = async (path, body, token) => {
    const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const acctN = 'Test ' + Math.random().toString(36).slice(2, 8), acctN2 = acctN + ' B';
  const acct1 = await post('register', { name: acctN, pin: '4821' });
  check('a player can create an account', acct1.status === 200 && acct1.token && acct1.player.stats.games === 0);
  check("a name can't be registered twice", (await post('register', { name: acctN.toUpperCase(), pin: '9999' })).status === 409);
  check('a short PIN is refused', (await post('register', { name: acctN + 'x', pin: '12' })).status === 400);
  check('the wrong PIN is refused', (await post('login', { name: acctN, pin: '0000' })).status === 401);
  const acctIn = await post('login', { name: acctN.toLowerCase(), pin: '4821' });
  check('the right PIN signs in', acctIn.status === 200 && acctIn.token);
  const acctKept = await post('commander', { cmdr: { name: 'Atraxa, Praetors\' Voice', art: 'https://example.com/a.jpg' } }, acctIn.token);
  check('a commander is remembered', acctKept.status === 200 && acctKept.player.commanders[0].name.startsWith('Atraxa'));
  check('saving a commander needs a sign-in', (await post('commander', { cmdr: { name: 'X' } })).status === 401);
  const acct2 = await post('register', { name: acctN2, pin: '7733' });
  const acctN2Token = () => acct2.token;
  const recC = await client();
  let recG = MTG.newGame({ players: 3 }, { mode: 'local' });
  recG = MTG.apply(recG, { type: 'name', seat: 0, name: acctN, acct: acctN.toLowerCase() });
  recG = MTG.apply(recG, { type: 'name', seat: 1, name: acctN2, acct: acctN2.toLowerCase() });
  recG = MTG.apply(recG, { type: 'addCmdr', seat: 0, cmdr: { name: 'Atraxa, Praetors\' Voice' } });
  recG = MTG.apply(recG, { type: 'life', seat: 1, d: -40 });
  recG = MTG.apply(recG, { type: 'life', seat: 2, d: -40 });
  recC.send({ t: 'create', mode: 'local', game: recG });
  await sleep(120);
  recC.send({ t: 'record', winner: 0 });
  await sleep(250);
  check('a finished game is saved to the signed-in players', recC.last('recorded') && recC.last('recorded').ok && recC.last('recorded').players === 2);
  recC.send({ t: 'record', winner: 0 });
  await sleep(150);
  check("the same game can't be saved twice", recC.last('recorded').ok === false);
  const acctMe = await (await fetch(API + 'me', { headers: { Authorization: 'Bearer ' + acctIn.token } })).json();
  check('the winner gets the win, on the commander too', acctMe.player.stats.games === 1 && acctMe.player.stats.wins === 1 && acctMe.player.commanders[0].wins === 1);
  const acctMe2 = await (await fetch(API + 'me', { headers: { Authorization: 'Bearer ' + acct2.token } })).json();
  check('the loser gets the game without a win', acctMe2.player.stats.games === 1 && acctMe2.player.stats.wins === 0);

  // ---- profiles: icon, history, friends ----
  const iconSet = await post('icon', { icon: '🐉' }, acctIn.token);
  check('a player can choose an icon', iconSet.status === 200 && iconSet.player.icon === '🐉');
  check('game history records how long the game ran', acctMe.player.history[0].mins >= 1);
  check('game history lists who was at the table', acctMe.player.history[0].won === true && acctMe.player.history[0].table.length === 3);
  check('people you played with are suggested as friends', acctMe.player.playedWith.length === 1 && acctMe.player.playedWith[0].name === acctN2);
  const fr = await post('friend', { name: acctN2 }, acctIn.token);
  check('a friend can be added by name', fr.status === 200 && fr.player.friends.length === 1 && fr.player.friends[0].mutual === false && fr.player.playedWith.length === 0);
  check('an unknown friend name is refused', (await post('friend', { name: 'nobody ' + acctN }, acctIn.token)).status === 404);
  const frBack = await post('friend', { name: acctN }, acctN2Token());
  check('friends who add each other are marked mutual', frBack.player.friends[0].mutual === true && frBack.player.friends[0].icon === '🐉');
  const unfr = await post('friend/remove', { name: acctN2 }, acctIn.token);
  check('a friend can be removed', unfr.player.friends.length === 0);

  // ---- acknowledged actions (smooth taps on phones) ----
  const ackHost = await client();
  ackHost.send({ t: 'create', mode: 'hosted', game: MTG.newGame({ players: 2 }, { mode: 'hosted' }) });
  await sleep(120);
  ackHost.send({ t: 'act', a: { type: 'life', seat: 0, d: -1 }, n: 1 });
  ackHost.send({ t: 'act', a: { type: 'life', seat: 0, d: -1 }, n: 2 });
  await sleep(150);
  check('the server says which of a device\'s taps it has counted', ackHost.last('state').ack === 2 && ackHost.game.seats[0].life === 38);
  ackHost.send({ t: 'act', a: { type: 'nonsense' }, n: 3 });
  await sleep(120);
  check('a refused action is still acknowledged', ackHost.last('state').ack === 3 && ackHost.game.seats[0].life === 38);

  // ---- installable app and auto-update ----
  const BASE = API.replace('/v1/api/', '');
  const ver = await (await fetch(API + 'version')).json();
  const page = await (await fetch(BASE + '/v1/')).text();
  check('the page carries the build the server reports', /^[0-9a-f]{12}$/.test(ver.build) && page.includes('name="build" content="' + ver.build + '"'));
  const tvPage = await (await fetch(BASE + '/v1/tv')).text();
  check('the TV page carries the build too', tvPage.includes('content="' + ver.build + '"'));
  const man = await (await fetch(BASE + '/v1/manifest.json')).json();
  check('the manifest is installable (name, start, standalone display, 192 and 512 icons)', man.name && man.start_url === '/v1/' && man.scope === '/v1/' && ['fullscreen', 'standalone'].includes(man.display) && ['192x192', '512x512'].every((z) => man.icons.some((i) => i.sizes === z && i.purpose === 'any')));
  const swRes = await fetch(BASE + '/v1/sw.js');
  check('the service worker is served fresh', swRes.ok && /no-cache/.test(swRes.headers.get('cache-control') || ''));

  // ---- Google sign-in ----
  const cfg = await (await fetch(API + 'config')).json();
  const gTry = await post('google', { credential: 'x'.repeat(200) });
  check('a made-up Google sign-in is refused, or Google is off without a client id', cfg.googleClientId ? gTry.status === 401 : gTry.status === 503);

  // ---- rules questions ----
  const askOn = await (await fetch(API + 'ask')).json();
  const asked = await post('ask', { question: 'x' });
  check('an empty question is refused, or questions are off without a key', askOn.on ? asked.status === 400 : asked.status === 503);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
