const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ALLOWED_MINUTES = [30, 60, 120, 180];
const DEFAULT_MINUTES = 120;

app.use(express.static(path.join(__dirname, "public")));

const rooms = new Map();
const socketMeta = new Map(); // socket.id -> { name, roomCode }

function randomCode(len = 5) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function generateUniqueRoomCode() {
  let code = randomCode(5);
  while (rooms.has(code)) {
    code = randomCode(5);
  }
  return code;
}

function normalizeMode(mode) {
  if (mode === "monopoly") return "monopoly";
  if (mode === "big") return "big";
  return "classic";
}

function normalizeMinutes(mins) {
  const n = Number(mins);
  return ALLOWED_MINUTES.includes(n) ? n : DEFAULT_MINUTES;
}

function normalizeMonopolyPlayers(cnt) {
  const n = Number(cnt);
  return [2, 3, 4].includes(n) ? n : 4;
}

function makeSpecialPerm() {
  const a = [0, 1, 2];
  for (let i = 2; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function makeInitialCols() {
  return [0, 1, 2, 4];
}

function createClockState(totalMinutes) {
  const mins = normalizeMinutes(totalMinutes);
  const perPlayerMs = Math.floor((mins * 60 * 1000) / 3);
  return {
    totalMinutes: mins,
    perPlayerMs,
    remainingMs: [perPlayerMs, perPlayerMs, perPlayerMs],
    gameElapsedMs: 0,
    activeTurn: 0,
    running: false,
    lastTickAt: Date.now()
  };
}

function createMonopolyState(playerCount = 4) {
  const pCount = normalizeMonopolyPlayers(playerCount);
  return {
    playerCount: pCount,
    positions: [0, 0, 0, 0],
    money: [1500, 1500, 1500, 1500],
    jailed: [false, false, false, false],
    bankrupt: [false, false, false, false],
    owners: Array(40).fill(null),
    turn: 0,
    hasRolled: false,
    canBuyTile: null,
    dice: [1, 1],
    rollSeq: 0,
    lastEvent: "Gra rozpoczęta — kolej Pionka 1."
  };
}

function flushClock(room, now = Date.now()) {
  if (!room || room.mode === "monopoly" || !room.clock) return;
  const clk = room.clock;
  if (!clk.running || room.gameOver || room.isDraw) {
    clk.lastTickAt = now;
    return;
  }
  const elapsed = Math.max(0, now - (clk.lastTickAt || now));
  clk.lastTickAt = now;
  if (elapsed === 0) return;

  clk.gameElapsedMs += elapsed;
  const t = typeof room.turn === "number" ? room.turn : 0;
  const curRem = clk.remainingMs[t] ?? 0;
  const nextRem = Math.max(0, curRem - elapsed);
  clk.remainingMs[t] = nextRem;

  if (nextRem <= 0) {
    room.eliminated[t] = true;
    const aliveSeats = [0, 1, 2].filter((o) => !room.eliminated[o]);
    if (aliveSeats.length <= 1) {
      room.gameOver = true;
      clk.running = false;
    } else {
      let idx = (t + 1) % 3;
      for (let step = 0; step < 3; step++) {
        if (!room.eliminated[idx]) {
          room.turn = idx;
          break;
        }
        idx = (idx + 1) % 3;
      }
    }
  }
}

function createRoom(code, hostSocketId, opts = {}) {
  const mode = normalizeMode(opts.gameMode);
  const totalMinutes = normalizeMinutes(opts.totalMinutes);
  const monopolyPlayers = normalizeMonopolyPlayers(opts.monopolyPlayers);
  return {
    code,
    hostId: hostSocketId,
    mode,
    seats: [null, null, null, null],
    cols: makeInitialCols(),
    mv: [],
    sp: makeSpecialPerm(),
    turn: 0,
    eliminated: [false, false, false],
    drawOfferBy: null,
    isDraw: false,
    gameOver: false,
    clock: createClockState(totalMinutes),
    monopoly: createMonopolyState(monopolyPlayers)
  };
}

function serializeRoom(room, now = Date.now()) {
  flushClock(room, now);
  return {
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    seats: room.seats.map((s) => (s ? { id: s.id, name: s.name } : null)),
    cols: room.cols.slice(),
    mv: room.mv,
    sp: Array.isArray(room.sp) ? room.sp.slice() : makeSpecialPerm(),
    turn: room.turn,
    eliminated: room.eliminated.slice(),
    drawOfferBy: room.drawOfferBy,
    isDraw: room.isDraw,
    gameOver: room.gameOver,
    totalMinutes: room.clock.totalMinutes,
    clock: {
      totalMinutes: room.clock.totalMinutes,
      perPlayerMs: room.clock.perPlayerMs,
      remainingMs: room.clock.remainingMs.slice(),
      gameElapsedMs: room.clock.gameElapsedMs,
      activeTurn: room.turn,
      running: room.clock.running
    },
    monopoly: {
      playerCount: room.monopoly.playerCount,
      positions: room.monopoly.positions.slice(),
      money: room.monopoly.money.slice(),
      jailed: room.monopoly.jailed.slice(),
      bankrupt: room.monopoly.bankrupt.slice(),
      owners: room.monopoly.owners.slice(),
      turn: room.monopoly.turn,
      hasRolled: room.monopoly.hasRolled,
      canBuyTile: room.monopoly.canBuyTile,
      dice: room.monopoly.dice.slice(),
      rollSeq: room.monopoly.rollSeq,
      lastEvent: room.monopoly.lastEvent
    }
  };
}

function broadcastRoom(room) {
  if (!room) return;
  io.to(room.code).emit("roomUpdate", serializeRoom(room));
}

function getSeatLimit(room) {
  return room.mode === "monopoly" ? room.monopoly.playerCount : 3;
}

function findSocketSeat(room, socketId) {
  return room.seats.findIndex((s) => s && s.id === socketId);
}

function assignFreeColor(room, preferredColor) {
  if (
    typeof preferredColor === "number" &&
    preferredColor >= 0 &&
    preferredColor < 15 &&
    !room.cols.includes(preferredColor)
  ) {
    return preferredColor;
  }
  for (let i = 0; i < 15; i++) {
    if (!room.cols.includes(i)) return i;
  }
  return 0;
}

function assignSeat(room, socketId, name, preferredSeat = -1, preferredColor = null) {
  const existing = findSocketSeat(room, socketId);
  if (existing >= 0) {
    room.seats[existing].name = name;
    return existing;
  }
  const limit = getSeatLimit(room);
  if (preferredSeat >= 0 && preferredSeat < limit && !room.seats[preferredSeat]) {
    room.seats[preferredSeat] = { id: socketId, name };
    if (typeof preferredColor === "number") {
      room.cols[preferredSeat] = assignFreeColor(room, preferredColor);
    }
    return preferredSeat;
  }
  for (let i = 0; i < limit; i++) {
    if (!room.seats[i]) {
      room.seats[i] = { id: socketId, name };
      if (typeof preferredColor === "number") {
        room.cols[i] = assignFreeColor(room, preferredColor);
      }
      return i;
    }
  }
  return -1;
}

function resetChessMatch(room, totalMinutes = null) {
  const mins = normalizeMinutes(totalMinutes ?? room.clock.totalMinutes);
  room.mv = [];
  room.sp = makeSpecialPerm();
  room.turn = 0;
  room.eliminated = [false, false, false];
  room.drawOfferBy = null;
  room.isDraw = false;
  room.gameOver = false;
  room.clock = createClockState(mins);
}

function resetMonopolyMatch(room, playerCount = null) {
  const pCount = normalizeMonopolyPlayers(playerCount ?? room.monopoly.playerCount);
  room.monopoly = createMonopolyState(pCount);
  room.sp = makeSpecialPerm();
  room.drawOfferBy = null;
  room.isDraw = false;
  room.gameOver = false;
}

function getCurrentRoomAndSeat(socket) {
  const meta = socketMeta.get(socket.id);
  if (!meta || !meta.roomCode) return null;
  const room = rooms.get(meta.roomCode);
  if (!room) return null;
  const seat = findSocketSeat(room, socket.id);
  return { room, seat, meta };
}

function nextMonopolyTurn(mono, startAfter) {
  const count = mono.playerCount;
  for (let step = 1; step <= count; step++) {
    const idx = (startAfter + step) % count;
    if (!mono.bankrupt[idx]) {
      mono.turn = idx;
      mono.hasRolled = false;
      mono.canBuyTile = null;
      return;
    }
  }
}

const TILE_PRICES = {
  1: 60, 3: 60, 5: 200, 6: 100, 8: 100, 9: 120,
  11: 140, 12: 150, 13: 140, 14: 160, 15: 200,
  16: 180, 18: 180, 19: 200, 21: 220, 23: 220,
  24: 240, 25: 200, 26: 260, 27: 260, 28: 150,
  29: 280, 31: 300, 32: 300, 34: 320, 35: 200,
  37: 350, 39: 400
};

const TILE_RENTS = {
  1: 6, 3: 10, 5: 25, 6: 12, 8: 12, 9: 16,
  11: 20, 12: 25, 13: 20, 14: 24, 15: 25,
  16: 28, 18: 28, 19: 32, 21: 36, 23: 36,
  24: 40, 25: 25, 26: 44, 27: 44, 28: 25,
  29: 48, 31: 52, 32: 52, 34: 56, 35: 25,
  37: 70, 39: 100
};

const TILE_NAMES = {
  0: "START", 1: "Brązowa I", 2: "Kasa Społ.", 3: "Brązowa II", 4: "Podatek",
  5: "Kolej Pn.", 6: "Jasnonieb. I", 7: "Szansa", 8: "Jasnonieb. II", 9: "Jasnonieb. III",
  10: "WIĘZIENIE", 11: "Różowa I", 12: "Elektrownia", 13: "Różowa II", 14: "Różowa III",
  15: "Kolej Wsch.", 16: "Pomarańcz. I", 17: "Kasa Społ.", 18: "Pomarańcz. II", 19: "Pomarańcz. III",
  20: "PARKING", 21: "Czerwona I", 22: "Szansa", 23: "Czerwona II", 24: "Czerwona III",
  25: "Kolej Pd.", 26: "Żółta I", 27: "Żółta II", 28: "Wodociągi", 29: "Żółta III",
  30: "DO WIĘZIENIA", 31: "Zielona I", 32: "Zielona II", 33: "Kasa Społ.", 34: "Zielona III",
  35: "Kolej Zach.", 36: "Szansa", 37: "Granatowa I", 38: "Podatek bog.", 39: "Granatowa II"
};

function resolveMonopolyLanding(room, p) {
  const mono = room.monopoly;
  const pos = mono.positions[p];
  const pLabel = `Pionek ${p + 1}`;
  const tName = TILE_NAMES[pos] || `Pole ${pos}`;

  if (pos === 30) {
    mono.positions[p] = 10;
    mono.jailed[p] = true;
    mono.lastEvent = `${pLabel} trafia do więzienia!`;
    return;
  }

  if (pos === 4 || pos === 38) {
    const tax = pos === 4 ? 200 : 100;
    mono.money[p] -= tax;
    mono.lastEvent = `${pLabel} płaci podatek $${tax} na ${tName}.`;
    if (mono.money[p] < 0) {
      mono.money[p] = 0;
      mono.bankrupt[p] = true;
      mono.lastEvent = `${pLabel} zbankrutował na ${tName}!`;
    }
    return;
  }

  if (pos === 7 || pos === 22 || pos === 17 || pos === 33) {
    const delta = [100, 150, -50, 50, -100][Math.floor(Math.random() * 5)];
    mono.money[p] = Math.max(0, mono.money[p] + delta);
    mono.lastEvent = delta >= 0
      ? `${pLabel} (${tName}): +$${delta}!`
      : `${pLabel} (${tName}): -$${Math.abs(delta)}.`;
    return;
  }

  if (TILE_PRICES[pos]) {
    const owner = mono.owners[pos];
    if (owner === null || owner === undefined) {
      if (mono.money[p] >= TILE_PRICES[pos]) {
        mono.canBuyTile = pos;
        mono.lastEvent = `${pLabel} stanął na ${tName} ($${TILE_PRICES[pos]}).`;
      } else {
        mono.lastEvent = `${pLabel} stanął na ${tName} (za mało środków na zakup).`;
      }
    } else if (owner !== p && !mono.bankrupt[owner]) {
      const rent = TILE_RENTS[pos] || 20;
      const paid = Math.min(mono.money[p], rent);
      mono.money[p] -= paid;
      mono.money[owner] += paid;
      mono.lastEvent = `${pLabel} płaci $${paid} czynszu graczowi Pionek ${owner + 1} (${tName}).`;
      if (mono.money[p] <= 0 && rent > paid) {
        mono.money[p] = 0;
        mono.bankrupt[p] = true;
        mono.lastEvent = `${pLabel} zbankrutował przez czynsz na ${tName}!`;
      }
    } else {
      mono.lastEvent = `${pLabel} na swoim polu (${tName}).`;
    }
    return;
  }

  mono.lastEvent = `${pLabel} stanął na polu ${tName}.`;
}

io.on("connection", (socket) => {
  socketMeta.set(socket.id, { name: "Gracz", roomCode: null });

  socket.on("setName", (rawName) => {
    const name = String(rawName || "").trim().slice(0, 24) || "Gracz";
    const meta = socketMeta.get(socket.id) || { name, roomCode: null };
    meta.name = name;
    socketMeta.set(socket.id, meta);

    if (meta.roomCode && rooms.has(meta.roomCode)) {
      const room = rooms.get(meta.roomCode);
      const seat = findSocketSeat(room, socket.id);
      if (seat >= 0 && room.seats[seat]) {
        room.seats[seat].name = name;
        broadcastRoom(room);
      }
    }
  });

  socket.on("joinRoom", (payload = {}, cb) => {
    const ack = typeof cb === "function" ? cb : () => {};
    const rawCode = String(payload.roomCode || "").trim().toUpperCase();
    const name = String(payload.name || socketMeta.get(socket.id)?.name || "Gracz")
      .trim()
      .slice(0, 24) || "Gracz";

    let room = null;
    if (rawCode) {
      room = rooms.get(rawCode);
      if (!room) {
        return ack({ error: `Pokój "${rawCode}" nie istnieje.` });
      }
    } else {
      const code = generateUniqueRoomCode();
      room = createRoom(code, socket.id, payload);
      rooms.set(code, room);
    }

    const meta = socketMeta.get(socket.id) || { name, roomCode: null };
    if (meta.roomCode && meta.roomCode !== room.code && rooms.has(meta.roomCode)) {
      socket.leave(meta.roomCode);
    }

    meta.name = name;
    meta.roomCode = room.code;
    socketMeta.set(socket.id, meta);
    socket.join(room.code);

    if (!room.hostId) {
      room.hostId = socket.id;
    }

    assignSeat(room, socket.id, name, -1, payload.preferredColor);
    broadcastRoom(room);
    return ack({ ok: true, state: serializeRoom(room) });
  });

  socket.on("takeSeat", (seatIdx) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat, meta } = ctx;
    if (seat >= 0) return;
    const target = Number(seatIdx);
    const limit = getSeatLimit(room);
    if (target < 0 || target >= limit || room.seats[target]) return;
    if (room.mode !== "monopoly" && room.eliminated[target]) return;

    room.seats[target] = { id: socket.id, name: meta.name };
    broadcastRoom(room);
  });

  socket.on("changeColor", (colorIdx) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (seat < 0) return;
    const idx = Number(colorIdx);
    if (idx < 0 || idx >= 15) return;
    if (room.cols.includes(idx) && room.cols[seat] !== idx) return;

    room.cols[seat] = idx;
    broadcastRoom(room);
  });

  socket.on("confirmStart", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.mode === "monopoly" || room.gameOver || room.isDraw) return;
    room.clock.running = true;
    room.clock.lastTickAt = Date.now();
    broadcastRoom(room);
  });

  socket.on("makeMove", (moveData, metaInfo = {}) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.mode === "monopoly" || room.gameOver || room.isDraw) return;
    if (!Array.isArray(moveData) || moveData.length < 2) return;

    flushClock(room);

    const a = Number(moveData[0]);
    const b = Number(moveData[1]);
    const promo = moveData[2] ? String(moveData[2]) : null;
    const rolls = Array.isArray(moveData[3])
      ? moveData[3].slice(0, 4).map((x) => Number(x)).filter((x) => Number.isFinite(x))
      : null;

    if (!Number.isInteger(a) || !Number.isInteger(b)) return;

    room.mv.push([a, b, promo, rolls]);
    room.drawOfferBy = null;

    if (!room.clock.running) {
      room.clock.running = true;
    }
    room.clock.lastTickAt = Date.now();

    if (typeof metaInfo?.nextTurn === "number" && metaInfo.nextTurn >= 0 && metaInfo.nextTurn < 3) {
      room.turn = metaInfo.nextTurn;
    } else {
      room.turn = (room.turn + 1) % 3;
    }

    if (metaInfo?.gameOver) {
      room.gameOver = true;
      room.clock.running = false;
    }

    broadcastRoom(room);
  });

  socket.on("offerDraw", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode === "monopoly" || room.gameOver || room.isDraw) return;
    if (seat < 0 || seat >= 3 || room.eliminated[seat]) return;

    if (room.drawOfferBy === null) {
      room.drawOfferBy = seat;
    } else if (room.drawOfferBy === seat) {
      room.drawOfferBy = null;
    } else {
      room.isDraw = true;
      room.gameOver = true;
      room.drawOfferBy = null;
      room.clock.running = false;
    }
    broadcastRoom(room);
  });

  socket.on("changeMode", (nextMode, extra = {}) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.hostId !== socket.id) return;

    const mode = normalizeMode(nextMode);
    const pCount = normalizeMonopolyPlayers(extra?.monopolyPlayers ?? room.monopoly.playerCount);
    room.mode = mode;
    resetChessMatch(room);
    resetMonopolyMatch(room, pCount);
    room.sp = makeSpecialPerm();

    for (let i = getSeatLimit(room); i < room.seats.length; i++) {
      room.seats[i] = null;
    }

    broadcastRoom(room);
  });

  socket.on("changeTime", (mins) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.hostId !== socket.id) return;

    resetChessMatch(room, mins);
    broadcastRoom(room);
  });

  socket.on("setMonopolyPlayers", (cnt) => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.hostId !== socket.id) return;

    resetMonopolyMatch(room, cnt);
    for (let i = getSeatLimit(room); i < room.seats.length; i++) {
      room.seats[i] = null;
    }
    broadcastRoom(room);
  });

  socket.on("resetGame", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room } = ctx;
    if (room.hostId !== socket.id) return;

    if (room.mode === "monopoly") {
      resetMonopolyMatch(room, room.monopoly.playerCount);
    } else {
      resetChessMatch(room, room.clock.totalMinutes);
      room.monopoly = createMonopolyState(room.monopoly.playerCount);
      room.sp = makeSpecialPerm();
    }
    broadcastRoom(room);
  });

  socket.on("monopolyRoll", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode !== "monopoly") return;
    const mono = room.monopoly;
    if (seat !== mono.turn || mono.hasRolled || mono.bankrupt[seat]) return;

    const d1 = 1 + Math.floor(Math.random() * 6);
    const d2 = 1 + Math.floor(Math.random() * 6);
    mono.dice = [d1, d2];
    mono.rollSeq += 1;

    if (mono.jailed[seat]) {
      if (d1 === d2) {
        mono.jailed[seat] = false;
        const steps = d1 + d2;
        const prev = mono.positions[seat];
        const next = (prev + steps) % 40;
        if (prev + steps >= 40) mono.money[seat] += 200;
        mono.positions[seat] = next;
        mono.hasRolled = true;
        resolveMonopolyLanding(room, seat);
      } else {
        mono.hasRolled = true;
        mono.lastEvent = `Pionek ${seat + 1} wyrzucił ${d1}+${d2} i zostaje w więzieniu.`;
      }
      broadcastRoom(room);
      return;
    }

    const steps = d1 + d2;
    const prev = mono.positions[seat];
    const next = (prev + steps) % 40;
    if (prev + steps >= 40) {
      mono.money[seat] += 200;
    }
    mono.positions[seat] = next;
    mono.hasRolled = true;
    resolveMonopolyLanding(room, seat);
    broadcastRoom(room);
  });

  socket.on("monopolyPayBail", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode !== "monopoly") return;
    const mono = room.monopoly;
    if (seat !== mono.turn || mono.hasRolled || !mono.jailed[seat]) return;
    if (mono.money[seat] < 50) return;

    mono.money[seat] -= 50;
    mono.jailed[seat] = false;
    mono.lastEvent = `Pionek ${seat + 1} zapłacił $50 kaucji i wychodzi z więzienia.`;
    broadcastRoom(room);
  });

  socket.on("monopolyBuy", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode !== "monopoly") return;
    const mono = room.monopoly;
    if (seat !== mono.turn || mono.canBuyTile == null) return;

    const tileIdx = mono.canBuyTile;
    const price = TILE_PRICES[tileIdx];
    if (!price || mono.money[seat] < price || mono.owners[tileIdx] != null) return;

    mono.money[seat] -= price;
    mono.owners[tileIdx] = seat;
    mono.canBuyTile = null;
    mono.lastEvent = `Pionek ${seat + 1} kupił ${TILE_NAMES[tileIdx]} za $${price}.`;
    broadcastRoom(room);
  });

  socket.on("monopolySkipBuy", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode !== "monopoly") return;
    const mono = room.monopoly;
    if (seat !== mono.turn || mono.canBuyTile == null) return;

    const skipped = TILE_NAMES[mono.canBuyTile] || "pole";
    mono.canBuyTile = null;
    mono.lastEvent = `Pionek ${seat + 1} pominął zakup pola ${skipped}.`;
    broadcastRoom(room);
  });

  socket.on("monopolyEndTurn", () => {
    const ctx = getCurrentRoomAndSeat(socket);
    if (!ctx) return;
    const { room, seat } = ctx;
    if (room.mode !== "monopoly") return;
    const mono = room.monopoly;
    if (seat !== mono.turn || !mono.hasRolled) return;

    nextMonopolyTurn(mono, seat);
    mono.lastEvent = `Kolej gracza: Pionek ${mono.turn + 1}.`;
    broadcastRoom(room);
  });

  socket.on("disconnect", () => {
    const meta = socketMeta.get(socket.id);
    socketMeta.delete(socket.id);
    if (!meta || !meta.roomCode) return;

    const room = rooms.get(meta.roomCode);
    if (!room) return;

    flushClock(room);

    const seat = findSocketSeat(room, socket.id);
    if (seat >= 0) {
      room.seats[seat] = null;
    }

    if (room.hostId === socket.id) {
      const nextHost = room.seats.find((s) => s && s.id);
      room.hostId = nextHost ? nextHost.id : null;
    }

    const anyPresent = room.seats.some(Boolean);
    if (!anyPresent) {
      rooms.delete(room.code);
      return;
    }

    broadcastRoom(room);
  });
});

server.listen(PORT, () => {
  console.log(`Serwer działa na http://localhost:${PORT}`);
});
