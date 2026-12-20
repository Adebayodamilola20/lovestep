import express from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { games } from './shared/games/index.js';
import { AWAY_MS } from './shared/games/quiz.js';
import { PACKS, MODES } from './shared/packs.js';
import { CATEGORIES } from './shared/trivia.js';
import { createRecords } from './records.js';
import { createUsers } from './users.js';
import { createStore } from './store.js';

const root = fileURLToPath(new URL('.', import.meta.url));
// Local secrets (e.g. YOUTUBE_API_KEY) live in an untracked .env; on Render they're set in the dashboard.
try {
  for (const line of (await import('node:fs')).readFileSync(root + '.env', 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch { /* no .env: fine */ }
const store = await createStore(root + 'data');
// A fresh start: set RESET_PROGRESS to a new value and the next boot wipes every score and every room
// (quizzes, Between Us, games in progress), once. Accounts and chats stay, unless RESET_KEEP is set.
const meta = await store.load('meta', {});
let fresh = !!process.env.RESET_PROGRESS && meta.reset !== process.env.RESET_PROGRESS;
const userDb = await store.load('users', {});
let threadDb = await store.load('threads', {});
// With RESET_KEEP (a username) the fresh start also removes every other account, with its photo,
// sessions and chats. If no account has that username, nothing at all is reset.
const keep = (process.env.RESET_KEEP || '').trim().toLowerCase();
if (fresh && keep) {
  const all = Object.values(userDb.users ?? {});
  const kept = all.find((u) => u.lower === keep);
  if (!kept) {
    console.error(`RESET_KEEP: no account named "${keep}" (accounts: ${all.map((u) => u.username).join(', ')}). Nothing was reset.`);
    fresh = false;
  } else {
    const gone = all.filter((u) => u !== kept);
    for (const u of gone) await store.delBlob(`avatar-${u.id}.jpg`);
    userDb.users = { [kept.id]: kept };
    userDb.sessions = Object.fromEntries(Object.entries(userDb.sessions ?? {}).filter(([, s]) => s.id === kept.id));
    threadDb = {}; // every chat was with someone who is now gone
    store.save('users', userDb);
    store.save('threads', threadDb);
    console.log(`Accounts removed: ${gone.map((u) => u.username).join(', ') || 'none'}. Kept: ${kept.username}`);
  }
}
if (fresh) {
  store.save('records', {});
  store.save('rooms', []);
  store.save('meta', { ...meta, reset: process.env.RESET_PROGRESS });
  console.log('Progress reset:', process.env.RESET_PROGRESS);
}
const users = createUsers(store, userDb);
const records = createRecords(store, fresh ? {} : await store.load('records', {}));
// One conversation per couple, shared by the home page and every game: "uidA|uidB" -> messages.
const threads = threadDb;
const threadKey = (a, b) => [a, b].sort().join('|');
const THREAD_MAX = 300;

const app = express();
app.use(express.static(root + 'public'));
app.use('/shared', express.static(root + 'shared'));
app.get('/avatars/:file', async (req, res) => {
  const m = /^([0-9a-f-]{36})\.jpg$/.exec(req.params.file);
  const buf = m && await users.avatar(m[1]);
  if (!buf) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=2592000, immutable' }).send(buf);
});
// Self-hosted vendor assets: no third-party CDNs at runtime.
const vendor = { 'socket.io': 'socket.io/client-dist', three: 'three/build', 'three-addons': 'three/examples/jsm', geist: '@fontsource-variable/geist', 'geist-mono': '@fontsource-variable/geist-mono', phosphor: '@phosphor-icons/web/src' };
for (const [name, dir] of Object.entries(vendor)) app.use(`/vendor/${name}`, express.static(root + 'node_modules/' + dir, { maxAge: '7d' }));
app.get(['/r/:code', '/play/:game', '/between', '/between/:mode', '/between/c/:id', '/me', '/quiz'], (_req, res) => res.sendFile(root + 'public/index.html'));
/* ---------- Movie Night: full films from YouTube ----------
 * Searches run here so the API key never reaches the browser, and results are cached:
 * a search costs 100 of the free 10,000 daily units. */
const YT = 'https://www.googleapis.com/youtube/v3/';
const SHELVES = [
  { id: 'trending-ng', title: 'Trending in Nigeria', chart: { regionCode: 'NG' } },
  { id: 'reality', title: 'Reality TV', q: 'reality show full episode 2026', order: 'relevance' },
  { id: 'trailers', title: 'New trailers', q: 'official trailer 2026', order: 'relevance' },
  { id: 'new', title: 'New Nollywood', q: 'nollywood full movie 2026 latest', order: 'date', long: true },
  { id: 'trending', title: 'Trending worldwide', chart: { regionCode: 'US' } },
  { id: 'comedy', title: 'Comedy', q: 'comedy skit 2026', order: 'relevance' },
  { id: 'music', title: 'Music', chart: { regionCode: 'NG', videoCategoryId: '10' } },
];
const ytCache = new Map(); // key -> { at, data }
const decode = (t) => String(t || '').replace(/&#39;/g, '’').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const minutes = (iso) => { const [, h = 0, m = 0, sec = 0] = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '') ?? []; return +h * 60 + +m + (+sec >= 30 ? 1 : 0); };
const shape = (v) => ({
  id: v.id, title: decode(v.snippet.title), channel: decode(v.snippet.channelTitle),
  thumb: v.snippet.thumbnails.high?.url ?? v.snippet.thumbnails.medium?.url,
  published: v.snippet.publishedAt, mins: v.contentDetails ? minutes(v.contentDetails.duration) : null, views: +(v.statistics?.viewCount ?? 0) || null,
});
async function ytGet(path, params) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error('Movie search is not set up yet');
  const ck = path + JSON.stringify(params), hit = ytCache.get(ck);
  if (hit && Date.now() - hit.at < 3 * 3600_000) return hit.data;
  const res = await fetch(YT + path + '?' + new URLSearchParams({ ...params, key })).then((r) => r.json());
  if (res.error) throw new Error(res.error.message);
  ytCache.set(ck, { at: Date.now(), data: res });
  return res;
}
/** Search all of YouTube (any length, worldwide). `long` keeps only things over 40 minutes. */
async function ytSearch(q, { order = 'relevance', long = false } = {}) {
  const res = await ytGet('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', safeSearch: 'moderate', maxResults: '25', order, q, ...(long ? { videoDuration: 'long' } : {}) });
  const ids = res.items.map((i) => i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  // One cheap call (1 unit) for running times and views.
  const det = await ytGet('videos', { part: 'snippet,contentDetails,statistics', id: ids.join(',') });
  return det.items.map(shape).filter((v) => !long || v.mins >= 40);
}
/** YouTube's own charts: trending videos for a country (1 unit). */
async function ytChart({ regionCode, videoCategoryId }) {
  const res = await ytGet('videos', { part: 'snippet,contentDetails,statistics', chart: 'mostPopular', regionCode, maxResults: '25', ...(videoCategoryId ? { videoCategoryId } : {}) });
  return res.items.map(shape);
}
const corsOrigins = (process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim()).filter(Boolean);
app.use('/api', (req, res, next) => {
  const o = req.headers.origin;
  if (o && (!corsOrigins.length || corsOrigins.includes(o))) res.set({ 'Access-Control-Allow-Origin': o, Vary: 'Origin' });
  next();
});
app.get('/api/movies/shelves', async (_req, res) => {
  try {
    const shelves = await Promise.all(SHELVES.map(async (sh) => ({ id: sh.id, title: sh.title, items: await (sh.chart ? ytChart(sh.chart) : ytSearch(sh.q, sh)).catch(() => []) })));
    res.json({ shelves: shelves.filter((s) => s.items.length) });
  } catch (e) { res.status(503).json({ error: e.message }); }
});
app.get('/api/movies/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.json({ items: [] });
  try { res.json({ items: await ytSearch(q) }); } catch (e) { res.status(503).json({ error: e.message }); }
});

// How two phones find each other for a call. STUN alone fails whenever either phone is behind a
// mobile network's shared address (most mobile data), so calls also get a TURN relay when one is set:
// Cloudflare short-lived credentials (CF_TURN_KEY_ID + CF_TURN_KEY_TOKEN), else a fixed TURN_URL.
// Relay credentials cost money per use, so they go only to signed-in people, over the socket
// ('call:ice'); this open address hands out STUN only, for pages still running older code.
const STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
let turnCache = { at: 0, servers: null };
async function iceServers() {
  const keyId = process.env.CF_TURN_KEY_ID, token = process.env.CF_TURN_KEY_TOKEN;
  if (keyId && token) {
    // Credentials last 24 hours; refresh well before that.
    if (turnCache.servers && Date.now() - turnCache.at < 6 * 3600e3) return turnCache.servers;
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(5000),
      });
      const body = r.ok ? await r.json() : null;
      if (Array.isArray(body?.iceServers) && body.iceServers.length) {
        turnCache = { at: Date.now(), servers: body.iceServers };
        return turnCache.servers;
      }
      console.error('TURN credentials: Cloudflare answered', r.status);
    } catch (e) {
      console.error('TURN credentials:', e.message);
    }
    if (turnCache.servers) return turnCache.servers; // a slightly old set beats none
  }
  if (process.env.TURN_URL) {
    return [...STUN, { urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER, credential: process.env.TURN_PASS }];
  }
  return STUN;
}

app.get('/api/ice', (_req, res) => res.json({ iceServers: STUN }));

// Where the page finds this server. Served here it's "same address"; the Vercel build writes its own copy.
app.get('/config.js', (_req, res) => res.type('js').send('window.LS_API = "";'));
app.get('/health', (_req, res) => res.json({ ok: true, rooms: rooms.size }));

const server = createServer(app);
// Short heartbeats so a dropped phone is noticed within seconds, not a minute. Room for photo uploads.
// The website may be hosted elsewhere (Vercel) and connect here from its own address.
const origins = (process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim()).filter(Boolean);
const io = new Server(server, { pingInterval: 4000, pingTimeout: 6000, maxHttpBufferSize: 600_000, cors: { origin: origins.length ? origins : true } });

/** code -> { code, game, options, players: [{ uid, sid, connected, net }], state, seq, lastMove, prev, score, rematch, touched } */
const rooms = new Map();
const online = new Map(); // uid -> number of open sockets

// Rooms are saved (disk locally, MongoDB in production) so a restart never closes a game someone is in.
const SKIP = new Set(['timer', 'dropTimer', 'awayTimer', 'sid']);
function saveRooms() {
  store.save('rooms', () => JSON.parse(JSON.stringify([...rooms.values()], (k, v) => (SKIP.has(k) ? undefined : v))));
}
async function loadRooms() {
  for (const room of fresh ? [] : await store.load('rooms', [])) {
    if (!games[room.game]) continue; // a game that has since been removed
    // Nobody is connected after a restart; each player is reseated when their page reconnects.
    room.players.forEach((p) => Object.assign(p, { sid: null, connected: false, net: 'good' }));
    rooms.set(room.code, room);
  }
}
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  let code;
  do code = Array.from({ length: 5 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
  while (rooms.has(code));
  return code;
}

const nameOf = (uid) => users.get(uid)?.username ?? 'Player';
const personOf = (uid) => ({ ...users.publicUser(users.get(uid)), online: (online.get(uid) || 0) > 0 });

function payload(room, you) {
  const mod = games[room.game];
  const view = (s) => (s && mod.view ? mod.view(s, you) : s);
  return {
    code: room.code,
    game: room.game,
    you,
    players: room.players.map((p) => ({ ...personOf(p.uid), name: nameOf(p.uid), connected: p.connected, left: !!p.left, net: p.net || 'good' })),
    options: room.options,
    record: room.players.length === 2 ? records.between(room.players[you].uid, room.players[1 - you].uid, room.game) : null,
    state: view(room.state),
    prev: mod.animated ? view(room.prev) : null,
    seq: room.seq,
    lastMove: room.lastMove,
    score: room.score,
    rematch: room.rematch,
    now: Date.now(), // lets phones line their clocks up with the server (Movie Night sync)
  };
}

function broadcast(room) {
  room.touched = Date.now();
  saveRooms();
  room.players.forEach((p, i) => {
    if (p.sid) io.to(p.sid).emit('room', payload(room, i));
  });
}

// Quiz questions each pair has already seen, so new matches (and rematches) bring new ones.
const asked = new Map(); // "uidA|uidB" -> question texts, oldest first
const pairKey = (room) => room.players.map((p) => p.uid).sort().join('|');

function startGame(room) {
  let opts = room.options ?? {};
  if (room.game === 'quiz') {
    const key = pairKey(room), list = asked.get(key) ?? room.asked ?? [];
    if (room.state?.qs) list.push(...room.state.qs.map((q) => q.text));
    room.asked = [...new Set(list)].slice(-400);
    asked.set(key, room.asked);
    opts = { ...opts, avoid: room.asked };
  }
  room.state = games[room.game].init(opts);
  room.prev = null;
  room.lastMove = null;
  room.seq++;
  room.rematch = [false, false];
}

/** Server-driven games (the quiz clock) move on by themselves between moves. */
function arm(room) {
  clearTimeout(room.timer);
  const mod = games[room.game];
  if (!mod.nextTick || !room.state || room.state.winner != null || room.players.length < 2) return;
  const at = mod.nextTick(room.state);
  if (at == null) return;
  room.timer = setTimeout(() => {
    if (!room.state || room.state.winner != null) return;
    room.prev = room.state;
    room.state = mod.tick(structuredClone(room.state), Date.now());
    room.seq++;
    room.lastMove = null;
    finishIfOver(room);
    broadcast(room);
    arm(room);
  }, Math.max(0, at - Date.now()));
}

function forfeit(room, idx, msg) {
  if (!room.state || room.state.winner != null) return;
  room.prev = room.state;
  room.state = { ...room.state, winner: 1 - idx, msg, phase: 'done' };
  room.seq++;
  room.lastMove = { seq: room.seq, by: idx, move: { type: 'forfeit' } };
  clearTimeout(room.timer);
  finishIfOver(room);
  broadcast(room);
}

function finishIfOver(room) {
  const w = room.state.winner;
  if (w == null || room.players.length < 2) return;
  const [a, b] = room.players.map((p) => p.uid);
  if (w === 'done') records.sync(a, b, room.state.pack, room.state.score);
  else if (w === 0 || w === 1) { room.score[w]++; records.result(a, b, room.game, room.players[w].uid); }
  else records.result(a, b, room.game, null);
}

/** Tell everyone you've played (and anyone at a table with you) that you came or went. */
function announce(uid) {
  const msg = { id: uid, online: (online.get(uid) || 0) > 0, lastActive: users.get(uid)?.lastActive };
  for (const r of records.list(uid)) io.to('u:' + r.id).emit('presence', msg);
  for (const room of rooms.values()) {
    if (room.players.some((p) => p.uid === uid)) room.players.forEach((p) => p.uid !== uid && io.to('u:' + p.uid).emit('presence', msg));
  }
}

const reply = (args) => args.find((f) => typeof f === 'function') ?? (() => {});

io.on('connection', (socket) => {
  let user = users.bySession(socket.handshake.auth?.session);
  const uid = () => user?.id;

  if (user) {
    socket.join('u:' + user.id);
    online.set(user.id, (online.get(user.id) || 0) + 1);
    users.touch(user.id);
    if (online.get(user.id) === 1) announce(user.id);
  }

  /* ---------- accounts ---------- */
  socket.on('signup', (data, ...rest) => {
    const cb = reply([data, ...rest]);
    try { cb(users.signup(data ?? {})); } catch (e) { cb({ error: e.message }); }
  });
  socket.on('login', (data, ...rest) => {
    const cb = reply([data, ...rest]);
    try { cb(users.login(data ?? {})); } catch (e) { cb({ error: e.message }); }
  });
  socket.on('logout', ({ session } = {}) => users.logout(session));

  /** Who I am, my main person (most recent opponent) and everyone I've played. */
  socket.on('me', (...args) => {
    const cb = reply(args);
    if (!user) return cb({ auth: false });
    // Chat and call are there from day one, without playing a game first.
    for (const id of users.others(user.id)) if (!records.knows(user.id, id)) records.meet(user.id, id);
    const people = records.list(user.id).filter((r) => !users.isBlocked(r.id)).map((r) => ({ ...r, person: { ...personOf(r.id), phone: users.phoneOf(r.id) } })).filter((r) => r.person.id);
    cb({ user: { ...personOf(user.id), phone: users.phoneOf(user.id) }, partner: people[0]?.person ?? null, people });
  });

  socket.on('profile', async (data, ...rest) => {
    const cb = reply([data, ...rest]);
    if (!user) return cb({ error: 'Please log in' });
    try {
      let out = users.update(user.id, data ?? {});
      if (data?.avatar) out = await users.setAvatar(user.id, data.avatar);
      if (data?.removeAvatar) out = await users.removeAvatar(user.id);
      user = users.get(user.id);
      for (const room of rooms.values()) if (room.players.some((p) => p.uid === user.id)) broadcast(room);
      cb({ user: out });
    } catch (e) { cb({ error: e.message }); }
  });

  // Everything below needs an account.
  const guard = (fn) => (...args) => {
    if (!user) return reply(args)({ error: 'Please log in', auth: false });
    fn(...args);
  };
  const seat = (code) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return {};
    return { room, idx: room.players.findIndex((p) => p.uid === uid()) };
  };

  /* ---------- rooms ---------- */
  socket.on('create', guard(({ game, options } = {}, cb) => {
    const mod = games[game];
    if (!mod) return cb?.({ error: 'Unknown game' });
    const opts = mod.validOptions ? mod.validOptions(options) : {};
    if (!opts) return cb?.({ error: 'That pack doesn’t exist' });
    const code = newCode();
    rooms.set(code, {
      code, game, options: opts,
      players: [{ uid: uid(), sid: socket.id, connected: true }],
      state: null, prev: null, seq: 0, lastMove: null,
      score: [0, 0], rematch: [false, false], touched: Date.now(),
    });
    // Answer-at-your-own-pace games start before the partner arrives.
    if (mod.meta.startAlone) startGame(rooms.get(code));
    saveRooms();
    cb?.({ code });
  }));

  // Lets an invite link show "Stephen wants to play Chess" before the guest takes a seat.
  socket.on('peek', ({ code } = {}, cb) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return cb?.({ error: 'That game room doesn’t exist (it may have expired).' });
    const idx = room.players.findIndex((p) => p.uid === uid());
    const pack = PACKS[room.options?.pack];
    const host = room.players[0] ? personOf(room.players[0].uid) : null;
    cb?.({
      game: room.game, host: host?.username ?? 'A friend', hostAvatar: host?.avatar ?? null,
      seated: idx >= 0, full: idx < 0 && room.players.length >= 2,
      pack: pack ? { title: pack.title, mode: MODES[pack.mode].name }
        : room.game === 'quiz' ? { title: room.options.cat === 'mixed' ? 'Mixed bag' : CATEGORIES[room.options.cat].name, mode: 'Quiz Duel', quiz: true, n: room.options.n ?? 10, secs: room.options.secs ?? 20 } : null,
      // Your own Between Us rounds: enough to show My turn / Their turn / Results.
      summary: idx >= 0 && room.game === 'between' && room.state ? {
        pack: room.state.pack, finished: room.state.winner != null, score: room.state.score,
        mine: room.state.progress[idx], theirs: room.state.progress[1 - idx], total: room.state.qs.length,
        partner: room.players[1 - idx] ? nameOf(room.players[1 - idx].uid) : null,
        partnerAvatar: room.players[1 - idx] ? personOf(room.players[1 - idx].uid).avatar : null,
      } : null,
    });
  });

  socket.on('join', guard(({ code } = {}, cb) => {
    const { room, idx } = seat(code);
    if (!room) return cb?.({ error: 'That game room doesn’t exist (it may have expired).' });
    if (idx >= 0) {
      Object.assign(room.players[idx], { sid: socket.id, connected: true, left: false });
      clearTimeout(room.players[idx].dropTimer);
      clearTimeout(room.players[idx].awayTimer);
    } else if (room.players.length < 2) {
      room.players.push({ uid: uid(), sid: socket.id, connected: true });
      if (room.players[0].uid !== uid()) records.meet(room.players[0].uid, uid());
      if (!room.state) { startGame(room); arm(room); }
      announce(uid());
    } else return cb?.({ error: 'This room already has two players.' });
    cb?.({ ok: true });
    broadcast(room);
  }));

  // Leaving the room on purpose (back button, another page). The other player is told straight away.
  socket.on('leave', guard(({ code } = {}) => {
    const { room, idx } = seat(code);
    if (!room || idx < 0) return;
    const p = room.players[idx];
    if (p.sid !== socket.id) return; // another device of theirs is still in the room
    Object.assign(p, { sid: null, connected: false, left: true, net: 'good' });
    clearTimeout(p.dropTimer);
    const live = room.state && room.state.winner == null && room.players.length === 2;
    if (live && games[room.game].meta.strict) return forfeit(room, idx, `${nameOf(p.uid)} left the quiz, so ${nameOf(room.players[1 - idx].uid)} wins.`);
    broadcast(room);
  }));

  socket.on('move', guard(({ code, move } = {}, cb) => {
    const { room, idx } = seat(code);
    if (!room || idx < 0) return cb?.({ error: 'You are not in this room' });
    if (!room.state) return cb?.({ error: 'Waiting for an opponent' });
    if (room.state.winner != null) return cb?.({ error: 'The game is over' });
    let next;
    try {
      if (move?.type === 'resign') {
        next = { ...room.state, winner: 1 - idx, msg: `${nameOf(uid())} resigned.` };
      } else if (move?.type === 'away' || move?.type === 'back') {
        // The quiz's anti-cheat: the app went to the background. Staying away too long loses; a reload is back in time.
        if (!games[room.game].meta.strict) return cb?.({ error: 'Nothing to do' });
        const p = room.players[idx];
        clearTimeout(p.awayTimer);
        if (move.type === 'away' && room.players.length === 2) {
          p.awayTimer = setTimeout(() => forfeit(room, idx, `${nameOf(p.uid)} left the quiz, so ${nameOf(room.players[1 - idx].uid)} wins.`), AWAY_MS);
        }
        return cb?.({ ok: true });
      } else if (move?.type === 'forfeit') {
        // The quiz's anti-cheat: leaving the app mid-question hands the match over.
        if (!games[room.game].meta.strict || room.players.length < 2) return cb?.({ error: 'Nothing to forfeit' });
        forfeit(room, idx, `${nameOf(uid())} left the quiz, so ${nameOf(room.players[1 - idx].uid)} wins.`);
        return cb?.({ ok: true });
      } else {
        next = games[room.game].move(structuredClone(room.state), idx, move ?? {}, { now: Date.now() });
      }
    } catch (err) {
      return cb?.({ error: err.message || 'Illegal move' });
    }
    room.prev = room.state;
    room.state = next;
    room.seq++;
    room.lastMove = { seq: room.seq, by: idx, move };
    finishIfOver(room);
    users.touch(uid());
    cb?.({ ok: true });
    broadcast(room);
    arm(room);
  }));

  socket.on('rematch', guard(({ code } = {}) => {
    const { room, idx } = seat(code);
    if (!room || idx < 0 || room.state?.winner == null) return;
    room.rematch[idx] = true;
    if (room.rematch.every(Boolean)) {
      // Swap seats so the other player goes first next round.
      room.players.reverse();
      room.score.reverse();
      startGame(room);
      arm(room);
    }
    broadcast(room);
  }));

  /* ---------- voice calls: the server only rings and passes connection details; audio goes phone to phone ---------- */
  const missed = (from, to) => {
    const msg = { id: randomUUID(), from, text: '', call: 'missed', at: Date.now() };
    const list = (threads[threadKey(from, to)] ??= []);
    list.push(msg);
    if (list.length > THREAD_MAX) list.splice(0, list.length - THREAD_MAX);
    store.save('threads', threads);
    for (const id of [from, to]) io.to('u:' + id).emit('dm', { ...msg, with: id === from ? to : from });
  };
  // Connection settings for a call, relay included: signed-in people only (see iceServers()).
  socket.on('call:ice', guard(async (_ = {}, cb) => {
    cb?.({ iceServers: await iceServers() });
  }));
  socket.on('call:invite', guard(({ to, callId } = {}, cb) => {
    if (!okPartner(to)) return cb?.({ error: 'Nobody to call' });
    if (!(online.get(to) > 0)) { missed(uid(), to); return cb?.({ error: 'offline', phone: users.phoneOf(to) }); }
    io.to('u:' + to).emit('call:incoming', { from: personOf(uid()), callId: String(callId).slice(0, 64) });
    cb?.({ ok: true, phone: users.phoneOf(to) });
  }));
  // Rang out with no answer: leave a missed call in your chat.
  socket.on('call:missed', guard(({ to } = {}) => { if (okPartner(to)) missed(uid(), to); }));
  // Answer, decline, hang up and the WebRTC handshake all pass straight through to the other person.
  for (const ev of ['call:accept', 'call:decline', 'call:end', 'call:signal', 'call:busy']) {
    socket.on(ev, guard(({ to, callId, data } = {}) => {
      if (!okPartner(to)) return;
      io.to('u:' + to).emit(ev, { from: uid(), callId, data });
      // Answered on one of your phones: stop the others ringing.
      if (ev === 'call:accept' || ev === 'call:decline') socket.to('u:' + uid()).emit('call:taken', { callId });
    }));
  }

  /* ---------- chat: one thread per couple, on every page ---------- */
  const okPartner = (to) => to && to !== uid() && users.get(to);
  socket.on('dm:history', (...args) => {
    const cb = reply(args), { to } = args[0] ?? {};
    if (!user || !okPartner(to)) return cb({ messages: [] });
    cb({ messages: threads[threadKey(uid(), to)] ?? [] });
  });
  socket.on('dm', guard(({ to, text, invite } = {}, cb) => {
    if (!okPartner(to)) return cb?.({ error: 'Nobody to message yet' });
    const msg = { id: randomUUID(), from: uid(), text: String(text || '').trim().slice(0, 500), at: Date.now() };
    // An invite card: a link to a game room, shown with Copy and Open buttons.
    if (invite?.code && rooms.has(String(invite.code).toUpperCase())) {
      const room = rooms.get(String(invite.code).toUpperCase());
      msg.invite = { code: room.code, game: games[room.game].meta.name };
    }
    if (!msg.text && !msg.invite) return cb?.({ error: 'Empty message' });
    const list = (threads[threadKey(uid(), to)] ??= []);
    list.push(msg);
    if (list.length > THREAD_MAX) list.splice(0, list.length - THREAD_MAX);
    store.save('threads', threads);
    for (const id of [uid(), to]) io.to('u:' + id).emit('dm', { ...msg, with: id === uid() ? to : uid() });
    users.touch(uid());
    cb?.({ ok: true });
  }));
  socket.on('dm:typing', guard(({ to, on } = {}) => {
    if (okPartner(to)) io.to('u:' + to).emit('dm:typing', { from: uid(), on: !!on });
  }));

  // Connection quality: clients time a round trip and report good / weak.
  socket.on('ping2', (cb) => cb?.(Date.now()));
  socket.on('net', ({ q } = {}) => {
    if (!user) return;
    const quality = q === 'weak' ? 'weak' : 'good';
    for (const room of rooms.values()) {
      const p = room.players.find((pl) => pl.uid === user.id);
      if (p && p.net !== quality) { p.net = quality; broadcast(room); }
    }
  });

  socket.on('records', (...args) => reply(args)(user ? records.list(user.id).map((r) => ({ ...r, person: personOf(r.id) })) : []));

  socket.on('disconnect', () => {
    for (const room of rooms.values()) {
      const p = room.players.find((pl) => pl.sid === socket.id);
      if (p) {
        p.connected = false;
        p.sid = null;
        p.net = 'good';
        broadcast(room);
        // In a live quiz, staying away (closing the app to look something up) loses the match.
        if (games[room.game].meta.strict && room.state && room.state.winner == null && room.players.length === 2) {
          const idx = room.players.indexOf(p);
          p.dropTimer = setTimeout(() => {
            if (!p.connected) forfeit(room, idx, `${nameOf(p.uid)} left the quiz for too long, so ${nameOf(room.players[1 - idx].uid)} wins.`);
          }, 10000);
        }
      }
    }
    if (user) {
      const n = (online.get(user.id) || 1) - 1;
      if (n <= 0) online.delete(user.id); else online.set(user.id, n);
      users.touch(user.id);
      if (n <= 0) announce(user.id);
    }
  });
});

// Drop rooms nobody has touched in a while: a month for Between Us (answered at your own pace), three days for the rest.
const DAY = 24 * 60 * 60 * 1000;
setInterval(() => {
  let dropped = false;
  for (const [code, room] of rooms) {
    const keep = room.game === 'between' ? 30 * DAY : 3 * DAY;
    if (room.touched < Date.now() - keep && room.players.every((p) => !p.connected)) { rooms.delete(code); dropped = true; }
  }
  if (dropped) saveRooms();
}, 10 * 60 * 1000).unref();

await loadRooms();
for (const room of rooms.values()) arm(room);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Simphen running on http://localhost:${PORT}`));
