const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const fs = require('fs');
const WORDS = require(fs.existsSync(path.join(__dirname, 'words.json')) ? './words.json' : './palavras.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PUB = path.join(__dirname, 'public');
if (fs.existsSync(PUB)) {
  app.use(express.static(PUB));
} else { // arquivos soltos na raiz: serve só as telas, nunca o servidor nem as palavras
  app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
  ['host.html', 'player.html', 'style.css'].forEach(f => app.get('/' + f, (req, res) => res.sendFile(path.join(__dirname, f))));
}

const MIN_PLAYERS = Number(process.env.MIN_PLAYERS) || 3;
const MAX_PLAYERS = 10;
const ROUNDS = Math.min(Number(process.env.ROUNDS) || 5, WORDS.length);
const DUR = { WORD_SHOW: 10, DEFINITION_CREATION: 90, VOTING: 45, REVEAL: 30 };
const NEXT = { WORD_SHOW: 'DEFINITION_CREATION', DEFINITION_CREATION: 'VOTING', VOTING: 'REVEAL' };
const rooms = new Map();

const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const similar = (a, b) => {
  const x = new Set(norm(a).split(' ')), y = new Set(norm(b).split(' '));
  const inter = [...x].filter(w => y.has(w)).length;
  return inter / (x.size + y.size - inter) >= 0.8;
};
function makeCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let c;
  do { c = Array.from({ length: 4 }, () => L[Math.floor(Math.random() * L.length)]).join(''); } while (rooms.has(c));
  return c;
}
function newRoom(hostId) {
  return { code: makeCode(), hostId, players: new Map(), status: 'LOBBY', round: 0, total: ROUNDS, deck: [],
    word: null, phase: null, endsAt: 0, timer: null, cleanup: null,
    defs: new Map(), exact: new Set(), options: [], votes: new Map(), reveal: null };
}

function startGame(room) {
  room.players.forEach(p => { p.score = 0; });
  room.deck = shuffle([...WORDS]).slice(0, room.total);
  room.round = 0; room.status = 'IN_PROGRESS';
  nextRound(room);
}
function nextRound(room) {
  room.round++;
  if (room.round > room.total) {
    clearTimeout(room.timer); room.status = 'FINISHED'; room.phase = null; return emit(room);
  }
  room.word = room.deck[room.round - 1];
  room.defs.clear(); room.exact.clear(); room.options = []; room.votes.clear(); room.reveal = null;
  setPhase(room, 'WORD_SHOW');
}
function setPhase(room, phase) {
  clearTimeout(room.timer);
  room.phase = phase;
  room.endsAt = Date.now() + DUR[phase] * 1000;
  if (phase === 'VOTING') buildOptions(room);
  if (phase === 'REVEAL') computeReveal(room);
  emit(room);
  room.timer = setTimeout(() => advance(room), DUR[phase] * 1000);
}
function advance(room) {
  if (room.phase === 'REVEAL') nextRound(room);
  else setPhase(room, NEXT[room.phase]);
}

function buildOptions(room) {
  const opts = [{ text: room.word.def, kind: 'true', authors: [] }];
  for (const [pid, text] of room.defs) {
    if (room.exact.has(pid)) continue; // fundida com a definição verdadeira
    const same = opts.find(o => o.kind === 'player' && norm(o.text) === norm(text));
    if (same) same.authors.push(pid); else opts.push({ text, kind: 'player', authors: [pid] });
  }
  shuffle(opts).forEach((o, i) => { o.id = 'opt' + i; });
  room.options = opts;
}
function computeReveal(room) {
  const gains = {};
  const add = (pid, n) => { gains[pid] = (gains[pid] || 0) + n; };
  room.exact.forEach(pid => add(pid, 5));
  const voters = Object.fromEntries(room.options.map(o => [o.id, []]));
  for (const [pid, oid] of room.votes) {
    const o = room.options.find(x => x.id === oid);
    voters[oid].push(pid);
    if (o.kind === 'true') add(pid, 2);
    else if (o.kind === 'player') o.authors.forEach(a => add(a, 1));
  }
  for (const pid in gains) room.players.get(pid).score += gains[pid];
  room.reveal = {
    definition: room.word.def, gains,
    options: room.options.map(o => ({ id: o.id, text: o.text, kind: o.kind,
      authors: o.kind === 'true' ? [...room.exact] : o.authors, voters: voters[o.id] }))
  };
}
function allIn(room, map) {
  const conn = [...room.players.values()].filter(p => p.connected);
  return conn.length > 0 && conn.every(p => map.has(p.id));
}

function baseState(room) {
  return {
    code: room.code, status: room.status, round: room.round, total: room.total, phase: room.phase,
    endsAt: room.endsAt, now: Date.now(), dur: room.phase ? DUR[room.phase] : 0, min: MIN_PLAYERS,
    word: room.status === 'IN_PROGRESS' ? room.word.term : null,
    players: [...room.players.values()].map(p => ({ id: p.id, nick: p.nick, score: p.score, connected: p.connected })),
    submitted: room.defs.size, voted: room.votes.size,
    reveal: room.phase === 'REVEAL' ? room.reveal : null
  };
}
function emit(room) {
  const base = baseState(room);
  const opts = room.phase === 'VOTING' ? room.options : null;
  io.to(room.hostId).emit('state', { ...base, options: opts && opts.map(o => ({ id: o.id, text: o.text })) });
  for (const p of room.players.values()) {
    if (!p.sid) continue;
    io.to(p.sid).emit('state', { ...base,
      options: opts && opts.map(o => ({ id: o.id, text: o.text, mine: o.authors.includes(p.id) })),
      me: { id: p.id, nick: p.nick, submitted: room.defs.has(p.id), voted: room.votes.get(p.id) || null } });
  }
}

io.on('connection', socket => {
  const hostRoom = () => { const r = rooms.get(socket.data.code); return r && r.hostId === socket.id ? r : null; };

  socket.on('host:create', (_, cb) => {
    const room = newRoom(socket.id);
    rooms.set(room.code, room);
    socket.data = { role: 'host', code: room.code };
    cb({ code: room.code }); emit(room);
  });
  socket.on('host:resume', (code, cb) => {
    const room = rooms.get(code);
    if (!room) return cb({ ok: false });
    clearTimeout(room.cleanup); room.hostId = socket.id;
    socket.data = { role: 'host', code };
    cb({ ok: true }); emit(room);
  });
  socket.on('host:start', () => {
    const room = hostRoom();
    if (room && room.status === 'LOBBY' && [...room.players.values()].filter(p => p.connected).length >= MIN_PLAYERS) startGame(room);
  });
  socket.on('host:restart', () => {
    const room = hostRoom();
    if (!room || room.status !== 'FINISHED') return;
    room.status = 'LOBBY'; room.players.forEach(p => { p.score = 0; });
    for (const [id, p] of room.players) if (!p.connected) room.players.delete(id);
    emit(room);
  });

  socket.on('player:join', ({ code, nick, pid }, cb) => {
    const room = rooms.get(String(code || '').toUpperCase());
    nick = String(nick || '').trim().slice(0, 14);
    if (!room) return cb({ ok: false, error: 'Sala não encontrada. Confira o código.', fatal: true });
    let p = room.players.get(pid);
    if (!p) {
      if (room.status !== 'LOBBY') return cb({ ok: false, error: 'A partida já começou.', fatal: true });
      if (!nick) return cb({ ok: false, error: 'Digite um apelido.' });
      if (room.players.size >= MAX_PLAYERS) return cb({ ok: false, error: 'A sala está cheia.', fatal: true });
      if ([...room.players.values()].some(x => norm(x.nick) === norm(nick))) return cb({ ok: false, error: 'Esse apelido já está em uso.' });
      p = { id: pid, nick, score: 0, sid: null, connected: true };
      room.players.set(pid, p);
    }
    p.sid = socket.id; p.connected = true;
    socket.data = { role: 'player', code: room.code, pid };
    cb({ ok: true, code: room.code, nick: p.nick }); emit(room);
  });
  socket.on('player:definition', text => {
    const room = rooms.get(socket.data.code), pid = socket.data.pid;
    if (!room || room.phase !== 'DEFINITION_CREATION' || room.defs.has(pid)) return;
    text = String(text || '').trim().slice(0, 140);
    if (!text) return;
    room.defs.set(pid, text);
    if (similar(text, room.word.def)) room.exact.add(pid);
    if (allIn(room, room.defs)) advance(room); else emit(room);
  });
  socket.on('player:vote', oid => {
    const room = rooms.get(socket.data.code), pid = socket.data.pid;
    if (!room || room.phase !== 'VOTING' || room.votes.has(pid)) return;
    const o = room.options.find(x => x.id === oid);
    if (!o || o.authors.includes(pid)) return; // nunca vota na própria resposta
    room.votes.set(pid, oid);
    if (allIn(room, room.votes)) advance(room); else emit(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data && socket.data.code);
    if (!room) return;
    if (socket.data.role === 'host') {
      if (room.hostId === socket.id) room.cleanup = setTimeout(() => { clearTimeout(room.timer); rooms.delete(room.code); }, 30 * 60 * 1000);
      return;
    }
    const p = room.players.get(socket.data.pid);
    if (!p || p.sid !== socket.id) return;
    p.connected = false; p.sid = null;
    if (room.status === 'LOBBY') room.players.delete(p.id);
    emit(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Significado Oculto rodando em http://localhost:${PORT}`));
