const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const DATA_FILE = path.join(__dirname, 'data.json');

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      return {
        leaderboard: Array.isArray(parsed.leaderboard) ? parsed.leaderboard : [],
        friendRequests: Array.isArray(parsed.friendRequests) ? parsed.friendRequests : [],
        friendships: Array.isArray(parsed.friendships) ? parsed.friendships : [],
        googleAccounts: Array.isArray(parsed.googleAccounts) ? parsed.googleAccounts : [],
        passwordAccounts: Array.isArray(parsed.passwordAccounts) ? parsed.passwordAccounts : []
      };
    }
  } catch (_) {}
  return { leaderboard: [], friendRequests: [], friendships: [], googleAccounts: [], passwordAccounts: [] };
}

let db = loadData();
function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (_) {}
}

function normCode(c) {
  return String(c || '').trim().toUpperCase();
}

function getPlayerName(code, fallback = 'لاعب') {
  const c = normCode(code);
  const found = db.leaderboard.find(x => normCode(x.code) === c);
  return (found && found.name) || fallback;
}

const GOOGLE_CLIENT_ID = '745096702458-ha3osjaciua0k11qbra4ve5tpif0ji0g.apps.googleusercontent.com';

function verifyGoogleIdToken(idToken) {
  return new Promise((resolve, reject) => {
    const url = 'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken);
    https.get(url, (resp) => {
      let raw = '';
      resp.on('data', chunk => raw += chunk);
      resp.on('end', () => {
        try {
          const data = JSON.parse(raw);
          if (resp.statusCode !== 200 || !data.sub) return reject(new Error('Invalid Google token'));
          if (data.aud !== GOOGLE_CLIENT_ID) return reject(new Error('Client ID mismatch'));
          resolve(data);
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

// PWA static assets
app.get('/manifest.json', (_req, res) => res.sendFile(path.join(__dirname, 'manifest.json')));
app.get('/sw.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'sw.js'));
});
app.get('/icon-192.png', (_req, res) => res.sendFile(path.join(__dirname, 'icon-192.png')));
app.get('/icon-512.png', (_req, res) => res.sendFile(path.join(__dirname, 'icon-512.png')));

// Serve the game HTML directly at /
app.get('/', (_req, res) => {
  const idx = path.join(__dirname, 'index.html');
  const game = path.join(__dirname, 'fracture_arena.html');
  if (fs.existsSync(game)) return res.sendFile(game);
  if (fs.existsSync(idx)) return res.sendFile(idx);
  res.status(200).send('Fracture Arena Server is running.');
});

// Google Sign-In verification & cloud account sync
app.post('/auth/google', async (req, res) => {
  try {
    const idToken = String((req.body && req.body.idToken) || '').trim();
    const localProfile = (req.body && req.body.profile && typeof req.body.profile === 'object') ? req.body.profile : null;
    if (!idToken) return res.status(400).json({ ok: false, error: 'Missing idToken' });
    const info = await verifyGoogleIdToken(idToken);
    const sub = String(info.sub);
    let acc = db.googleAccounts.find(a => a.sub === sub);
    if (!acc) {
      acc = {
        sub,
        email: String(info.email || ''),
        name: String(info.name || ''),
        picture: String(info.picture || ''),
        profile: localProfile || null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      db.googleAccounts.push(acc);
      saveData();
      return res.json({ ok: true, isNew: true, email: acc.email, name: acc.name, picture: acc.picture, sub: acc.sub, profile: acc.profile });
    }
    acc.email = String(info.email || acc.email || '');
    acc.name = String(info.name || acc.name || '');
    acc.picture = String(info.picture || acc.picture || '');
    acc.updatedAt = Date.now();
    if (!acc.profile && localProfile) acc.profile = localProfile;
    saveData();
    return res.json({ ok: true, isNew: false, email: acc.email, name: acc.name, picture: acc.picture, sub: acc.sub, profile: acc.profile });
  } catch (err) {
    return res.status(401).json({ ok: false, error: err && err.message ? err.message : 'Auth failed' });
  }
});

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  try {
    const derived = crypto.scryptSync(String(password), String(salt), 64);
    const expected = Buffer.from(String(expectedHex || ''), 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_) {
    return false;
  }
}

// Username + Password registration & login
app.post('/auth/register', (req, res) => {
  const username = String((req.body && req.body.username) || '').trim().slice(0, 24);
  const password = String((req.body && req.body.password) || '');
  const localProfile = (req.body && req.body.profile && typeof req.body.profile === 'object') ? req.body.profile : null;
  if (username.length < 2) return res.status(400).json({ ok: false, error: 'الاسم يجب أن يكون حرفين على الأقل' });
  if (password.length < 4) return res.status(400).json({ ok: false, error: 'كلمة السر يجب أن تكون 4 أحرف على الأقل' });
  const usernameKey = username.toLowerCase();
  if (db.passwordAccounts.some(a => a.usernameKey === usernameKey)) {
    return res.status(409).json({ ok: false, error: 'هذا الاسم مسجل مسبقاً — اضغط دخول أو اختر اسماً آخر' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  const sessionToken = crypto.randomBytes(24).toString('hex');
  const acc = {
    usernameKey,
    username,
    salt,
    hash,
    sessionToken,
    profile: localProfile || null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  db.passwordAccounts.push(acc);
  saveData();
  return res.json({ ok: true, username: acc.username, sessionToken, profile: acc.profile });
});

app.post('/auth/login', (req, res) => {
  const username = String((req.body && req.body.username) || '').trim().slice(0, 24);
  const password = String((req.body && req.body.password) || '');
  if (!username || !password) return res.status(400).json({ ok: false, error: 'أدخل الاسم وكلمة السر' });
  const usernameKey = username.toLowerCase();
  const acc = db.passwordAccounts.find(a => a.usernameKey === usernameKey);
  if (!acc || !verifyPassword(password, acc.salt, acc.hash)) {
    return res.status(401).json({ ok: false, error: 'الاسم أو كلمة السر غير صحيحة' });
  }
  if (!acc.sessionToken) {
    acc.sessionToken = crypto.randomBytes(24).toString('hex');
    saveData();
  }
  return res.json({ ok: true, username: acc.username, sessionToken: acc.sessionToken, profile: acc.profile });
});

app.post('/profile/cloud-save', (req, res) => {
  const sub = String((req.body && req.body.sub) || '').trim();
  const username = String((req.body && req.body.username) || '').trim().toLowerCase();
  const sessionToken = String((req.body && req.body.sessionToken) || '').trim();
  const prof = req.body && req.body.profile;
  if (!prof || typeof prof !== 'object') return res.status(400).json({ ok: false });

  let saved = false;
  if (sub) {
    const gAcc = db.googleAccounts.find(a => a.sub === sub);
    if (gAcc) {
      gAcc.profile = prof;
      gAcc.updatedAt = Date.now();
      saved = true;
    }
  }
  if (username && sessionToken) {
    const pAcc = db.passwordAccounts.find(a => a.usernameKey === username && a.sessionToken === sessionToken);
    if (pAcc) {
      pAcc.profile = prof;
      pAcc.updatedAt = Date.now();
      saved = true;
    }
  }
  if (!saved) return res.status(404).json({ ok: false });
  saveData();
  res.json({ ok: true });
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ ok: true, time: Date.now() });
});

// Leaderboard
app.get('/leaderboard', (_req, res) => {
  res.json(db.leaderboard);
});

app.post('/leaderboard', (req, res) => {
  const code = normCode(req.body && req.body.code);
  const name = String((req.body && req.body.name) || '').trim().slice(0, 28);
  const wins = Math.max(0, Number(req.body && req.body.wins) || 0);
  if (!code || !name) return res.status(400).json({ ok: false, error: 'Missing code or name' });

  const idx = db.leaderboard.findIndex(x => normCode(x.code) === code);
  if (idx >= 0) {
    db.leaderboard[idx].name = name;
    db.leaderboard[idx].wins = Math.max(Number(db.leaderboard[idx].wins) || 0, wins);
    db.leaderboard[idx].updatedAt = Date.now();
  } else {
    db.leaderboard.push({ code, name, wins, updatedAt: Date.now() });
  }
  saveData();
  res.json({ ok: true });
});

// Send Friend Request (persistent + live push)
app.post('/friend-request', (req, res) => {
  const fromCode = normCode(req.body && req.body.fromCode);
  const fromName = String((req.body && req.body.fromName) || getPlayerName(fromCode, 'لاعب')).trim().slice(0, 28);
  let toCode = normCode(req.body && req.body.toCode);
  const toNameQuery = String((req.body && req.body.toName) || '').trim().toLowerCase();

  if (!fromCode) return res.status(400).json({ ok: false, error: 'Missing fromCode' });

  if (!toCode && toNameQuery) {
    const match = db.leaderboard.find(x => x.name && x.name.trim().toLowerCase() === toNameQuery)
      || db.leaderboard.find(x => x.name && x.name.trim().toLowerCase().includes(toNameQuery));
    if (match) toCode = normCode(match.code);
  }

  if (!toCode) {
    return res.status(404).json({ ok: false, error: 'Player not found' });
  }
  if (toCode === fromCode) {
    return res.status(400).json({ ok: false, error: 'Cannot add yourself' });
  }

  const alreadyFriends = db.friendships.some(f =>
    (f.a === fromCode && f.b === toCode) || (f.a === toCode && f.b === fromCode)
  );
  if (alreadyFriends) {
    return res.json({ ok: true, alreadyFriends: true, toCode });
  }

  const exists = db.friendRequests.find(r => r.fromCode === fromCode && r.toCode === toCode && r.status === 'pending');
  if (!exists) {
    db.friendRequests.unshift({
      id: `${fromCode}_${toCode}_${Date.now()}`,
      fromCode,
      fromName,
      toCode,
      status: 'pending',
      createdAt: Date.now()
    });
    saveData();
  }

  // Push live over WebSocket if target is online
  pushToPresence(toCode, {
    type: 'friend_request',
    fromCode,
    fromName,
    toCode
  });

  res.json({ ok: true, toCode });
});

// Get incoming pending friend requests for a player
app.get('/friend-requests', (req, res) => {
  const code = normCode(req.query && req.query.code);
  if (!code) return res.status(400).json({ ok: false, error: 'Missing code' });
  const pending = db.friendRequests.filter(r => r.toCode === code && r.status === 'pending');
  res.json(pending);
});

// Respond to a friend request (accept or reject)
app.post('/friend-respond', (req, res) => {
  const myCode = normCode(req.body && req.body.myCode);
  const myName = String((req.body && req.body.myName) || getPlayerName(myCode, 'صديق')).trim().slice(0, 28);
  const fromCode = normCode(req.body && req.body.fromCode);
  const accept = !!(req.body && req.body.accept);

  if (!myCode || !fromCode) return res.status(400).json({ ok: false, error: 'Missing codes' });

  db.friendRequests = db.friendRequests.filter(r => !(r.fromCode === fromCode && r.toCode === myCode && r.status === 'pending'));

  if (accept) {
    const exists = db.friendships.some(f =>
      (f.a === myCode && f.b === fromCode) || (f.a === fromCode && f.b === myCode)
    );
    if (!exists) {
      db.friendships.push({ a: myCode, b: fromCode, createdAt: Date.now() });
    }
    pushToPresence(fromCode, {
      type: 'party_invite',
      roomCode: 'FRACC1',
      fromCode: myCode,
      fromName: myName,
      toCode: fromCode
    });
  } else {
    pushToPresence(fromCode, {
      type: 'party_invite',
      roomCode: 'FRREJ1',
      fromCode: myCode,
      fromName: myName,
      toCode: fromCode
    });
  }

  saveData();
  res.json({ ok: true, accept });
});

// Get mutual friends list for a player
app.get('/friends', (req, res) => {
  const code = normCode(req.query && req.query.code);
  if (!code) return res.status(400).json({ ok: false, error: 'Missing code' });
  const list = [];
  for (const f of db.friendships) {
    if (f.a === code) list.push({ code: f.b, name: getPlayerName(f.b, f.b) });
    else if (f.b === code) list.push({ code: f.a, name: getPlayerName(f.a, f.a) });
  }
  res.json(list);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Presence & Room state
const presenceMap = new Map(); // code -> Set<ws>
const rooms = new Map();       // roomCode -> { code, isPublic, modeSize, difficulty, selectedMap, host, guests: Map<slotId, ws> }

function safeSend(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }
}

function pushToPresence(code, obj) {
  const set = presenceMap.get(normCode(code));
  if (!set) return false;
  let sent = false;
  for (const client of set) {
    if (client.readyState === 1) {
      safeSend(client, obj);
      sent = true;
    }
  }
  return sent;
}

function getRequiredPublic(modeSize) {
  if (modeSize === 1) return 2;
  if (modeSize === 2) return 4;
  if (modeSize === 3) return 6;
  return 5;
}

function nextSlotId(room) {
  const order = [];
  if (room.modeSize === 4) {
    for (let i = 1; i < 5; i++) order.push(`ffa${i}`);
  } else {
    for (let i = 1; i < room.modeSize; i++) order.push(`b${i}`);
    for (let i = 0; i < room.modeSize; i++) order.push(`r${i}`);
  }
  for (const sid of order) {
    if (!room.guests.has(sid)) return sid;
  }
  return null;
}

function cleanupSocket(ws) {
  if (ws._presenceCode) {
    const set = presenceMap.get(ws._presenceCode);
    if (set) {
      set.delete(ws);
      if (set.size === 0) presenceMap.delete(ws._presenceCode);
    }
  }
  if (ws._roomCode) {
    const room = rooms.get(ws._roomCode);
    if (room) {
      if (room.host === ws) {
        for (const [, gWs] of room.guests) safeSend(gWs, { type: 'host_left' });
        rooms.delete(ws._roomCode);
      } else if (ws._slotId && room.guests.get(ws._slotId) === ws) {
        room.guests.delete(ws._slotId);
        safeSend(room.host, { type: 'guest_left', slotId: ws._slotId });
      }
    }
  }
}

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || !msg.type) return;

    if (msg.type === 'register_presence') {
      const code = normCode(msg.code);
      if (!code) return;
      ws._presenceCode = code;
      if (!presenceMap.has(code)) presenceMap.set(code, new Set());
      presenceMap.get(code).add(ws);
      return;
    }

    if (msg.type === 'party_invite' || msg.type === 'friend_request') {
      const toCode = normCode(msg.toCode);
      if (toCode) pushToPresence(toCode, msg);
      return;
    }

    if (msg.type === 'create_private') {
      cleanupSocket(ws);
      const code = normCode(msg.code) || Math.random().toString(36).slice(2, 8).toUpperCase();
      const room = {
        code,
        isPublic: false,
        modeSize: msg.modeSize || 1,
        difficulty: msg.difficulty || 'normal',
        selectedMap: msg.selectedMap || 'orbit',
        host: ws,
        guests: new Map()
      };
      rooms.set(code, room);
      ws._roomCode = code;
      ws._isHost = true;
      safeSend(ws, { type: 'room_created', code, isPublic: false });
      return;
    }

    if (msg.type === 'join_private') {
      cleanupSocket(ws);
      const code = normCode(msg.code);
      const room = rooms.get(code);
      if (!room) {
        safeSend(ws, { type: 'join_error', reason: 'لم يتم العثور على الغرفة' });
        return;
      }
      if (!room.isPublic && (1 + room.guests.size) >= 3) {
        safeSend(ws, { type: 'join_error', reason: 'الفريق كامل (الحد الأقصى 3 لاعبين)' });
        return;
      }
      const slotId = nextSlotId(room);
      if (!slotId) {
        safeSend(ws, { type: 'join_error', reason: 'الغرفة ممتلئة حالياً' });
        return;
      }
      room.guests.set(slotId, ws);
      ws._roomCode = code;
      ws._slotId = slotId;
      ws._isHost = false;
      safeSend(room.host, { type: 'guest_joined', slotId });
      safeSend(ws, {
        type: 'lobby_sync',
        assignedId: slotId,
        modeSize: room.modeSize,
        difficulty: room.difficulty,
        selectedMap: room.selectedMap,
        isPublic: false,
        playMode: 'private'
      });
      return;
    }

    if (msg.type === 'join_public') {
      cleanupSocket(ws);
      const modeSize = msg.modeSize || 3;
      const required = getRequiredPublic(modeSize);
      let joinedRoom = null;
      for (const room of rooms.values()) {
        if (room.isPublic && room.modeSize === modeSize && (1 + room.guests.size) < required) {
          joinedRoom = room;
          break;
        }
      }
      if (!joinedRoom) {
        const code = 'PUB-' + Math.random().toString(36).slice(2, 8).toUpperCase();
        const room = {
          code,
          isPublic: true,
          modeSize,
          difficulty: msg.difficulty || 'normal',
          selectedMap: msg.selectedMap || 'orbit',
          host: ws,
          guests: new Map()
        };
        rooms.set(code, room);
        ws._roomCode = code;
        ws._isHost = true;
        safeSend(ws, { type: 'room_created', code, isPublic: true });
      } else {
        const slotId = nextSlotId(joinedRoom);
        if (!slotId) return;
        joinedRoom.guests.set(slotId, ws);
        ws._roomCode = joinedRoom.code;
        ws._slotId = slotId;
        ws._isHost = false;
        safeSend(joinedRoom.host, { type: 'guest_joined', slotId });
        safeSend(ws, {
          type: 'lobby_sync',
          assignedId: slotId,
          modeSize: joinedRoom.modeSize,
          difficulty: joinedRoom.difficulty,
          selectedMap: joinedRoom.selectedMap,
          isPublic: true,
          playMode: 'ranked',
          realCount: 1 + joinedRoom.guests.size,
          requiredCount: required
        });
      }
      return;
    }

    if (msg.type === 'kick_guest' && ws._roomCode) {
      const room = rooms.get(ws._roomCode);
      if (room && room.host === ws && msg.slotId) {
        const gWs = room.guests.get(msg.slotId);
        if (gWs) {
          safeSend(gWs, { type: 'kicked', targetSlotId: msg.slotId });
          room.guests.delete(msg.slotId);
          gWs._roomCode = null;
          gWs._slotId = null;
        }
      }
      return;
    }

    if (msg.type === 'relay' && msg.payload && ws._roomCode) {
      const room = rooms.get(ws._roomCode);
      if (!room) return;
      if (ws === room.host) {
        for (const [, gWs] of room.guests) safeSend(gWs, msg.payload);
      } else {
        const payload = Object.assign({}, msg.payload);
        if (ws._slotId && !payload.slotId) payload.slotId = ws._slotId;
        safeSend(room.host, payload);
      }
    }
  });

  ws.on('close', () => cleanupSocket(ws));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Fracture Arena server running on port ${PORT}`);
});
