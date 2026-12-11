const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, onlineQueues: Object.fromEntries(Object.entries(publicQueues).map(([k, v]) => [k, v.length])) }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Fracture Arena Multiplayer Server is running!');
});

const wss = new WebSocketServer({ server });

// rooms: Map<roomCode, { code, isPublic, modeSize, difficulty, hostWs, clients: Map<slotId, ws> }>
const rooms = new Map();
const publicQueues = { 1: [], 2: [], 3: [], 4: [] };

function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? genCode() : code;
}

function getSlotOrder(modeSize, isPublic) {
  const order = [];
  if (isPublic) {
    for (let i = 0; i < modeSize; i++) {
      order.push(`r${i}`);
      if (i > 0) order.push(`b${i}`);
    }
  } else {
    for (let i = 1; i < modeSize; i++) order.push(`b${i}`);
    for (let i = 0; i < modeSize; i++) order.push(`r${i}`);
  }
  return order;
}

function safeSend(ws, data) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(data)); } catch (_) {}
  }
}

function broadcastRoom(room, data, excludeWs = null) {
  if (room.hostWs !== excludeWs) safeSend(room.hostWs, data);
  for (const cws of room.clients.values()) {
    if (cws !== excludeWs) safeSend(cws, data);
  }
}

function broadcastLobbySync(room) {
  const realCount = 1 + room.clients.size;
  const requiredCount = room.isPublic ? room.modeSize * 2 : 2;
  const payload = {
    type: 'lobby_sync',
    modeSize: room.modeSize,
    difficulty: room.difficulty,
    isPublic: room.isPublic,
    realCount,
    requiredCount
  };
  broadcastRoom(room, payload);
}

function cleanupClient(ws) {
  // Remove from public queues
  for (const m of [1, 2, 3, 4]) {
    publicQueues[m] = publicQueues[m].filter(item => item.ws !== ws);
  }
  if (!ws._roomCode) return;
  const room = rooms.get(ws._roomCode);
  if (!room) return;

  if (room.hostWs === ws) {
    broadcastRoom(room, { type: 'host_left' }, ws);
    rooms.delete(room.code);
  } else if (ws._slotId) {
    room.clients.delete(ws._slotId);
    safeSend(room.hostWs, { type: 'guest_left', slotId: ws._slotId });
    broadcastLobbySync(room);
  }
  ws._roomCode = null;
  ws._slotId = null;
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!msg || !msg.type) return;

    if (msg.type === 'create_private') {
      cleanupClient(ws);
      const code = msg.code || genCode();
      const room = {
        code,
        isPublic: false,
        modeSize: Number(msg.modeSize) || 3,
        difficulty: msg.difficulty || 'normal',
        hostWs: ws,
        clients: new Map()
      };
      rooms.set(code, room);
      ws._roomCode = code;
      ws._slotId = 'b0';
      safeSend(ws, { type: 'room_created', code, isPublic: false });
      broadcastLobbySync(room);
    }

    else if (msg.type === 'join_private') {
      cleanupClient(ws);
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) {
        safeSend(ws, { type: 'join_error', reason: 'الغرفة غير موجودة!' });
        return;
      }
      const order = getSlotOrder(room.modeSize, false);
      const freeSlot = order.find(sid => !room.clients.has(sid));
      if (!freeSlot) {
        safeSend(ws, { type: 'room_full' });
        return;
      }
      room.clients.set(freeSlot, ws);
      ws._roomCode = code;
      ws._slotId = freeSlot;
      safeSend(ws, {
        type: 'lobby_sync',
        assignedId: freeSlot,
        modeSize: room.modeSize,
        difficulty: room.difficulty,
        isPublic: false,
        realCount: 1 + room.clients.size,
        requiredCount: 2
      });
      safeSend(room.hostWs, { type: 'guest_joined', slotId: freeSlot });
      broadcastLobbySync(room);
    }

    else if (msg.type === 'join_public') {
      cleanupClient(ws);
      const modeSize = [1, 2, 3, 4].includes(Number(msg.modeSize)) ? Number(msg.modeSize) : 3;
      const needed = modeSize * 2;
      const q = publicQueues[modeSize];

      // Find an existing waiting public room that isn't full yet
      let targetRoom = null;
      for (const r of rooms.values()) {
        if (r.isPublic && r.modeSize === modeSize && (1 + r.clients.size) < needed) {
          targetRoom = r;
          break;
        }
      }

      if (!targetRoom) {
        const code = 'PUB-' + genCode();
        targetRoom = {
          code,
          isPublic: true,
          modeSize,
          difficulty: msg.difficulty || 'normal',
          hostWs: ws,
          clients: new Map()
        };
        rooms.set(code, targetRoom);
        ws._roomCode = code;
        ws._slotId = 'b0';
        safeSend(ws, { type: 'room_created', code, isPublic: true });
        broadcastLobbySync(targetRoom);
      } else {
        const order = getSlotOrder(modeSize, true);
        const freeSlot = order.find(sid => !targetRoom.clients.has(sid));
        if (freeSlot) {
          targetRoom.clients.set(freeSlot, ws);
          ws._roomCode = targetRoom.code;
          ws._slotId = freeSlot;
          safeSend(ws, {
            type: 'lobby_sync',
            assignedId: freeSlot,
            modeSize: targetRoom.modeSize,
            difficulty: targetRoom.difficulty,
            isPublic: true,
            realCount: 1 + targetRoom.clients.size,
            requiredCount: needed
          });
          safeSend(targetRoom.hostWs, { type: 'guest_joined', slotId: freeSlot });
          broadcastLobbySync(targetRoom);
        }
      }
    }

    else if (msg.type === 'relay') {
      const room = rooms.get(ws._roomCode);
      if (!room) return;
      if (room.hostWs === ws) {
        if (msg.payload && msg.payload.type === 'lobby_sync') {
          room.modeSize = msg.payload.modeSize;
          room.difficulty = msg.payload.difficulty;
        }
        broadcastRoom(room, msg.payload, ws);
      } else {
        safeSend(room.hostWs, { ...msg.payload, slotId: ws._slotId });
      }
    }
  });

  ws.on('close', () => cleanupClient(ws));
  ws.on('error', () => cleanupClient(ws));
});

// Keepalive ping
setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => {
  console.log(`Fracture Arena Server listening on port ${PORT}`);
});
