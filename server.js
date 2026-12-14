const http = require('http');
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
        friendships: Array.isArray(parsed.friendships) ? parsed.friendships : []
      };
    }
  } catch (_) {}
  return { leaderboard: [], friendRequests: [], friendships: [] };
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
