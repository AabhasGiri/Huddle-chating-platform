const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { db, DATA_DIR, UPLOAD_DIR } = require('./db');

const PORT = process.env.PORT || 3000;
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const MAX_HISTORY = 100;
const MAX_MESSAGE = 1000;
const MAX_ROOMS_PER_USER = 10;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_RE = /^\/uploads\/[0-9a-f-]{36}\.(jpg|png|gif|webp)$/;

// ---------- Secret used to sign login tokens ----------
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const file = path.join(DATA_DIR, 'jwt-secret.txt');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    const secret = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}
const JWT_SECRET = loadSecret();

// ---------- Prepared queries ----------
const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  countUsers: db.prepare('SELECT COUNT(*) AS c FROM users'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)'),
  setBanned: db.prepare('UPDATE users SET banned = ? WHERE id = ?'),
  searchUsers: db.prepare('SELECT username, role, banned FROM users WHERE username LIKE ? ORDER BY created_at DESC LIMIT 100'),

  roomByName: db.prepare('SELECT * FROM rooms WHERE name = ?'),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  insertRoom: db.prepare('INSERT INTO rooms (name, owner_id, password_hash, created_at) VALUES (?, ?, ?, ?)'),
  deleteRoom: db.prepare('DELETE FROM rooms WHERE id = ?'),
  countOwned: db.prepare('SELECT COUNT(*) AS c FROM rooms WHERE owner_id = ?'),
  visibleRooms: db.prepare(`
    SELECT r.id, r.name, r.owner_id, (r.password_hash IS NOT NULL) AS locked
    FROM rooms r
    WHERE r.password_hash IS NULL
       OR r.owner_id = @uid
       OR @admin = 1
       OR EXISTS (SELECT 1 FROM room_access a WHERE a.room_id = r.id AND a.user_id = @uid)`),

  hasAccess: db.prepare('SELECT 1 FROM room_access WHERE room_id = ? AND user_id = ?'),
  grantAccess: db.prepare('INSERT OR IGNORE INTO room_access (room_id, user_id) VALUES (?, ?)'),

  isBanned: db.prepare('SELECT 1 FROM room_bans WHERE room_id = ? AND user_id = ?'),
  addBan: db.prepare('INSERT OR IGNORE INTO room_bans (room_id, user_id) VALUES (?, ?)'),
  removeBan: db.prepare('DELETE FROM room_bans WHERE room_id = ? AND user_id = ?'),
  listBans: db.prepare('SELECT u.username FROM room_bans b JOIN users u ON u.id = b.user_id WHERE b.room_id = ? ORDER BY u.username'),

  insertMessage: db.prepare('INSERT INTO messages (room_id, user_id, username, text, image, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  history: db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?'),
  imageInUse: db.prepare('SELECT 1 FROM messages WHERE image = ? LIMIT 1'),
  roomImages: db.prepare('SELECT DISTINCT image FROM messages WHERE room_id = ? AND image IS NOT NULL'),
};

if (ADMIN_USERNAME) {
  db.prepare("UPDATE users SET role = 'admin' WHERE username = ?").run(ADMIN_USERNAME);
}

// ---------- Helpers ----------
function slug(value) {
  const s = String(value || '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  return s.length >= 2 ? s : '';
}

function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role };
}

function signToken(u) {
  return jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '30d' });
}

function userFromToken(token) {
  try {
    const payload = jwt.verify(String(token || ''), JWT_SECRET);
    const u = q.userById.get(payload.id);
    return u && !u.banned ? u : null;
  } catch (e) {
    return null;
  }
}

function sniffImage(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const head = b.subarray(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function removeImageIfUnused(image) {
  if (!image || !IMAGE_RE.test(image)) return;
  if (q.imageInUse.get(image)) return;
  fs.unlink(path.join(UPLOAD_DIR, path.basename(image)), () => {});
}

// ---------- Web server ----------
const app = express();
app.set('trust proxy', process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : 1);
const server = http.createServer(app);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", 'https://fonts.googleapis.com'],
      fontSrc: ['https://fonts.gstatic.com'],
      imgSrc: ["'self'"],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: null,
    },
  },
}));
app.use(express.json({ limit: '10kb' }));

app.use('/uploads', express.static(UPLOAD_DIR, {
  index: false,
  maxAge: '7d',
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  },
}));
app.use(express.static(path.join(__dirname, 'public')));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again in a few minutes.' } });
const uploadLimiter = rateLimit({ windowMs: 60 * 1000, limit: 15, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many uploads. Wait a minute.' } });

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const user = userFromToken(header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!user) return res.status(401).json({ error: 'Please log in again.' });
  req.user = user;
  next();
}

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

app.post('/api/register', authLimiter, async (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!/^[A-Za-z0-9_.-]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3 to 20 characters: letters, numbers, dot, dash or underscore.' });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: 'Password must be 8 to 72 characters.' });
  }
  if (q.userByName.get(username)) return res.status(409).json({ error: 'That username is taken.' });

  const hash = await bcrypt.hash(password, 10);
  const isAdmin = q.countUsers.get().c === 0 || (ADMIN_USERNAME && username.toLowerCase() === ADMIN_USERNAME.toLowerCase());
  try {
    const info = q.insertUser.run(username, hash, isAdmin ? 'admin' : 'user', Date.now());
    const user = q.userById.get(info.lastInsertRowid);
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    res.status(409).json({ error: 'That username is taken.' });
  }
});

app.post('/api/login', authLimiter, async (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '').slice(0, 72);
  const user = q.userByName.get(username);
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) return res.status(401).json({ error: 'Wrong username or password.' });
  if (user.banned) return res.status(403).json({ error: 'This account is suspended.' });
  res.json({ token: signToken(user), user: publicUser(user) });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });

app.post('/api/upload', uploadLimiter, requireAuth, (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Images can be up to 5 MB.' : 'Upload failed.' });
    }
    if (!req.file) return res.status(400).json({ error: 'No image received.' });
    const ext = sniffImage(req.file.buffer);
    if (!ext) return res.status(400).json({ error: 'Only JPG, PNG, GIF or WebP images are allowed.' });
    const name = `${crypto.randomUUID()}.${ext}`;
    fs.writeFile(path.join(UPLOAD_DIR, name), req.file.buffer, (writeErr) => {
      if (writeErr) return res.status(500).json({ error: 'Could not save the image.' });
      res.json({ url: `/uploads/${name}` });
    });
  });
});

// ---------- Real-time chat ----------
const io = new Server(server, { maxHttpBufferSize: 1e5 });

io.use((socket, next) => {
  const user = userFromToken(socket.handshake.auth && socket.handshake.auth.token);
  if (!user) return next(new Error('unauthorized'));
  socket.data.user = { id: user.id, username: user.username };
  socket.data.recent = [];
  next();
});

// Who is online in which room: roomId -> Map(userId -> { username, sockets:Set })
const online = new Map();

function presenceAdd(roomId, socket) {
  let m = online.get(roomId);
  if (!m) { m = new Map(); online.set(roomId, m); }
  const uid = socket.data.user.id;
  let entry = m.get(uid);
  const first = !entry;
  if (!entry) { entry = { username: socket.data.user.username, sockets: new Set() }; m.set(uid, entry); }
  entry.sockets.add(socket.id);
  return first;
}

function presenceRemove(roomId, socket) {
  const m = online.get(roomId);
  if (!m) return false;
  const uid = socket.data.user.id;
  const entry = m.get(uid);
  if (!entry) return false;
  entry.sockets.delete(socket.id);
  if (entry.sockets.size > 0) return false;
  m.delete(uid);
  if (m.size === 0) online.delete(roomId);
  return true;
}

function badgeFor(userId, room) {
  const u = q.userById.get(userId);
  if (u && u.role === 'admin') return 'admin';
  if (room.owner_id === userId) return 'owner';
  return null;
}

function usersIn(room) {
  const m = online.get(room.id);
  if (!m) return [];
  return [...m.entries()]
    .map(([id, e]) => ({ username: e.username, badge: badgeFor(id, room) }))
    .sort((a, b) => a.username.localeCompare(b.username));
}

const isAdmin = (u) => u.role === 'admin';
const canModerate = (u, room) => isAdmin(u) || room.owner_id === u.id;
const hasAccess = (u, room) =>
  !room.password_hash || isAdmin(u) || room.owner_id === u.id || !!q.hasAccess.get(room.id, u.id);

function roomInfo(user, room) {
  const mod = canModerate(user, room);
  return { name: room.name, locked: !!room.password_hash, canModerate: mod, canDelete: mod && room.name !== 'lobby' };
}

function roomsFor(user) {
  return q.visibleRooms.all({ uid: user.id, admin: isAdmin(user) ? 1 : 0 })
    .map((r) => ({ name: r.name, locked: !!r.locked, count: online.get(r.id) ? online.get(r.id).size : 0, mine: r.owner_id === user.id }))
    .sort((a, b) => (a.name === 'lobby' ? -1 : b.name === 'lobby' ? 1 : b.count - a.count || a.name.localeCompare(b.name)));
}

let broadcastTimer = null;
function broadcastRooms() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    for (const s of io.sockets.sockets.values()) {
      const u = q.userById.get(s.data.user.id);
      if (u) s.emit('rooms', roomsFor(u));
    }
  }, 150);
}

const msgOut = (m) => ({ id: m.id, userId: m.user_id, user: m.username, text: m.text, image: m.image, time: m.created_at });
const roomChannel = (roomId) => 'r:' + roomId;

function leaveCurrent(socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  socket.leave(roomChannel(roomId));
  socket.data.roomId = null;
  const room = q.roomById.get(roomId);
  const last = presenceRemove(roomId, socket);
  if (room) {
    io.to(roomChannel(roomId)).emit('typing', { user: socket.data.user.username, typing: false });
    if (last) {
      io.to(roomChannel(roomId)).emit('users', usersIn(room));
      io.to(roomChannel(roomId)).emit('system', { text: `${socket.data.user.username} left`, time: Date.now() });
    }
  }
  broadcastRooms();
}

// Wrap handlers so one bad request never crashes the server.
function on(socket, event, handler) {
  socket.on(event, async (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
    try {
      await handler(args[0], ack);
    } catch (e) {
      console.error(`Error in "${event}":`, e);
      ack({ ok: false, error: 'Something went wrong.' });
    }
  });
}

io.on('connection', (socket) => {
  const fresh = () => q.userById.get(socket.data.user.id);
  const current = () => {
    const user = fresh();
    if (!user || user.banned) { socket.emit('suspended'); socket.disconnect(true); return {}; }
    const room = socket.data.roomId ? q.roomById.get(socket.data.roomId) : null;
    return { user, room };
  };

  socket.emit('rooms', roomsFor(fresh()));

  on(socket, 'create_room', async (p, ack) => {
    const { user } = current();
    if (!user) return;
    const name = slug(p && p.room);
    if (!name) return ack({ ok: false, error: 'Room names need 2 to 32 letters or numbers.' });
    if (q.roomByName.get(name)) return ack({ ok: false, error: 'A room with that name already exists.' });
    if (!isAdmin(user) && q.countOwned.get(user.id).c >= MAX_ROOMS_PER_USER) {
      return ack({ ok: false, error: `You can own up to ${MAX_ROOMS_PER_USER} rooms.` });
    }
    const pw = String((p && p.password) || '');
    if (pw && (pw.length < 4 || pw.length > 72)) return ack({ ok: false, error: 'Room passwords need 4 to 72 characters.' });
    const hash = pw ? await bcrypt.hash(pw, 10) : null;
    try {
      q.insertRoom.run(name, user.id, hash, Date.now());
    } catch (e) {
      return ack({ ok: false, error: 'A room with that name already exists.' });
    }
    broadcastRooms();
    ack({ ok: true, room: name });
  });

  on(socket, 'join', async (p, ack) => {
    const { user } = current();
    if (!user) return;
    const name = slug(p && p.room);
    const room = name ? q.roomByName.get(name) : null;
    if (!room) return ack({ ok: false, error: 'That room does not exist.' });
    if (q.isBanned.get(room.id, user.id)) return ack({ ok: false, error: 'You are banned from this room.' });

    if (!hasAccess(user, room)) {
      const pw = String((p && p.password) || '');
      if (!pw) return ack({ ok: false, needPassword: true });
      const now = Date.now();
      socket.data.pwFails = (socket.data.pwFails || []).filter((t) => now - t < 60000);
      if (socket.data.pwFails.length >= 5) {
        return ack({ ok: false, needPassword: true, error: 'Too many wrong passwords. Wait a minute.' });
      }
      if (!(await bcrypt.compare(pw, room.password_hash))) {
        socket.data.pwFails.push(now);
        return ack({ ok: false, needPassword: true, error: 'Wrong password.' });
      }
      q.grantAccess.run(room.id, user.id);
    }
    if (!q.roomById.get(room.id)) return ack({ ok: false, error: 'That room no longer exists.' });

    let first = false;
    if (socket.data.roomId !== room.id) {
      leaveCurrent(socket);
      socket.data.roomId = room.id;
      socket.join(roomChannel(room.id));
      first = presenceAdd(room.id, socket);
    }
    const history = q.history.all(room.id, MAX_HISTORY).reverse().map(msgOut);
    ack({ ok: true, room: roomInfo(user, room), history, users: usersIn(room) });

    if (first) {
      socket.to(roomChannel(room.id)).emit('system', { text: `${user.username} joined`, time: Date.now() });
      io.to(roomChannel(room.id)).emit('users', usersIn(room));
    }
    broadcastRooms();
  });

  on(socket, 'message', (p) => {
    const { user, room } = current();
    if (!user || !room) return;
    if (q.isBanned.get(room.id, user.id) || !hasAccess(user, room)) return;

    const text = String((p && p.text) || '').trim().slice(0, MAX_MESSAGE);
    let image = null;
    if (p && p.image) {
      if (!IMAGE_RE.test(p.image) || !fs.existsSync(path.join(UPLOAD_DIR, path.basename(p.image)))) {
        return socket.emit('notice', 'That image is no longer available.');
      }
      image = p.image;
    }
    if (!text && !image) return;

    const now = Date.now();
    socket.data.recent = socket.data.recent.filter((t) => now - t < 5000);
    if (socket.data.recent.length >= 6) {
      return socket.emit('notice', 'You are sending messages too fast. Wait a moment.');
    }
    socket.data.recent.push(now);

    const info = q.insertMessage.run(room.id, user.id, user.username, text || null, image, now);
    io.to(roomChannel(room.id)).emit('message', msgOut(q.messageById.get(info.lastInsertRowid)));
  });

  on(socket, 'typing', (isTyping) => {
    if (!socket.data.roomId) return;
    socket.to(roomChannel(socket.data.roomId)).emit('typing', { user: socket.data.user.username, typing: !!isTyping });
  });

  on(socket, 'delete_message', (id) => {
    const { user, room } = current();
    if (!user || !room) return;
    const msg = q.messageById.get(Number(id));
    if (!msg || msg.room_id !== room.id) return;
    if (msg.user_id !== user.id && !canModerate(user, room)) return socket.emit('notice', 'You cannot delete that message.');
    q.deleteMessage.run(msg.id);
    removeImageIfUnused(msg.image);
    io.to(roomChannel(room.id)).emit('message_deleted', msg.id);
  });

  // ----- Moderation -----
  function removeFromRoom(actor, room, target, banned) {
    const m = online.get(room.id);
    const entry = m && m.get(target.id);
    io.to(roomChannel(room.id)).emit('system', {
      text: `${target.username} was ${banned ? 'banned' : 'removed'} by ${actor.username}`,
      time: Date.now(),
    });
    if (entry) {
      for (const sid of [...entry.sockets]) {
        const s = io.sockets.sockets.get(sid);
        if (s) { s.emit('removed', { room: room.name, banned }); leaveCurrent(s); }
      }
    }
  }

  function checkTarget(actor, room, targetName) {
    if (!canModerate(actor, room)) return { error: 'Only the room owner or an admin can do that.' };
    const target = q.userByName.get(String(targetName || ''));
    if (!target) return { error: 'No such user.' };
    if (target.id === actor.id) return { error: 'You cannot do that to yourself.' };
    if (isAdmin(target)) return { error: 'Admins cannot be removed from rooms.' };
    if (target.id === room.owner_id && !isAdmin(actor)) return { error: 'The room owner cannot be removed.' };
    return { target };
  }

  on(socket, 'kick', (p, ack) => {
    const { user, room } = current();
    if (!user || !room) return;
    const r = checkTarget(user, room, p && p.username);
    if (r.error) return ack({ ok: false, error: r.error });
    removeFromRoom(user, room, r.target, false);
    ack({ ok: true });
  });

  on(socket, 'ban', (p, ack) => {
    const { user, room } = current();
    if (!user || !room) return;
    const r = checkTarget(user, room, p && p.username);
    if (r.error) return ack({ ok: false, error: r.error });
    q.addBan.run(room.id, r.target.id);
    removeFromRoom(user, room, r.target, true);
    ack({ ok: true });
  });

  on(socket, 'unban', (p, ack) => {
    const { user, room } = current();
    if (!user || !room) return;
    if (!canModerate(user, room)) return ack({ ok: false, error: 'Only the room owner or an admin can do that.' });
    const target = q.userByName.get(String((p && p.username) || ''));
    if (target) q.removeBan.run(room.id, target.id);
    ack({ ok: true });
  });

  on(socket, 'list_bans', (_p, ack) => {
    const { user, room } = current();
    if (!user || !room || !canModerate(user, room)) return ack({ ok: false, bans: [] });
    ack({ ok: true, bans: q.listBans.all(room.id).map((r) => r.username) });
  });

  on(socket, 'delete_room', (_p, ack) => {
    const { user, room } = current();
    if (!user || !room) return;
    if (!canModerate(user, room) || room.name === 'lobby') return ack({ ok: false, error: 'You cannot delete this room.' });
    const images = q.roomImages.all(room.id).map((r) => r.image);
    io.to(roomChannel(room.id)).emit('room_deleted', { room: room.name });
    const m = online.get(room.id);
    if (m) {
      for (const entry of m.values()) {
        for (const sid of entry.sockets) {
          const s = io.sockets.sockets.get(sid);
          if (s) { s.leave(roomChannel(room.id)); s.data.roomId = null; }
        }
      }
      online.delete(room.id);
    }
    q.deleteRoom.run(room.id);
    images.forEach(removeImageIfUnused);
    broadcastRooms();
    ack({ ok: true });
  });

  // ----- Admin -----
  on(socket, 'admin_users', (p, ack) => {
    const { user } = current();
    if (!user || !isAdmin(user)) return ack({ ok: false, error: 'Admins only.' });
    const term = String((p && p.q) || '').trim().replace(/[%_]/g, '').slice(0, 20);
    ack({ ok: true, users: q.searchUsers.all(`%${term}%`).map((u) => ({ username: u.username, role: u.role, banned: !!u.banned })) });
  });

  on(socket, 'admin_set_ban', (p, ack) => {
    const { user } = current();
    if (!user || !isAdmin(user)) return ack({ ok: false, error: 'Admins only.' });
    const target = q.userByName.get(String((p && p.username) || ''));
    if (!target) return ack({ ok: false, error: 'No such user.' });
    if (target.id === user.id || isAdmin(target)) return ack({ ok: false, error: 'You cannot suspend an admin.' });
    const banned = p.banned ? 1 : 0;
    q.setBanned.run(banned, target.id);
    if (banned) {
      for (const s of io.sockets.sockets.values()) {
        if (s.data.user.id === target.id) { s.emit('suspended'); s.disconnect(true); }
      }
    }
    ack({ ok: true });
  });

  socket.on('leave', () => leaveCurrent(socket));
  socket.on('disconnect', () => leaveCurrent(socket));
});

server.listen(PORT, () => {
  console.log(`Huddle is running at http://localhost:${PORT}`);
  console.log(`Data folder: ${DATA_DIR}`);
});
