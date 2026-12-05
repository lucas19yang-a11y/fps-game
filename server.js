const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

app.use(express.static(__dirname));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const rooms = new Map();
const socketToRoom = new Map();

const WEAPON_DAMAGE = {
  g18: { body: 24, head: 80 },
  ak47: { body: 32, head: 95 }
};

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function createRoomState(roomId, roomName = "") {
  return {
    roomId,
    roomName: roomName || `房間 ${roomId}`,
    players: {},
    score: { red: 0, blue: 0 },
    matchTimer: 120,
    roundActive: false,
    countdownTimer: null,
    matchInterval: null,
    c4: {
      planted: false,
      planting: false,
      defusing: false,
      timer: 30,
      interval: null
    },
    bullets: [],
    bulletInterval: null
  };
}

function ensureDefaultRoom() {
  if (!rooms.has("MAIN")) {
    rooms.set("MAIN", createRoomState("MAIN", "主要大廳"));
  }
  return rooms.get("MAIN");
}

function getSpawnForTeam(team) {
  if (team === "red") {
    return {
      x: -10 + (Math.random() - 0.5) * 6,
      y: 0.9,
      z: 25 + (Math.random() - 0.5) * 6,
      rotY: 0
    };
  }
  return {
    x: 10 + (Math.random() - 0.5) * 6,
    y: 0.9,
    z: -35 + (Math.random() - 0.5) * 6,
    rotY: Math.PI
  };
}

function clearTimers(room) {
  if (room.countdownTimer) {
    clearInterval(room.countdownTimer);
    room.countdownTimer = null;
  }
  if (room.matchInterval) {
    clearInterval(room.matchInterval);
    room.matchInterval = null;
  }
  if (room.c4.interval) {
    clearInterval(room.c4.interval);
    room.c4.interval = null;
  }
  if (room.bulletInterval) {
    clearInterval(room.bulletInterval);
    room.bulletInterval = null;
  }
}

function endRound(room, winner, reason) {
  if (!room.roundActive && winner !== "draw") return;
  room.roundActive = false;
  room.c4.planted = false;
  room.c4.planting = false;
  room.c4.defusing = false;
  if (room.matchInterval) {
    clearInterval(room.matchInterval);
    room.matchInterval = null;
  }
  if (room.c4.interval) {
    clearInterval(room.c4.interval);
    room.c4.interval = null;
  }

  if (winner === "red" || winner === "blue") {
    room.score[winner] = (room.score[winner] || 0) + 1;
  }

  io.to(room.roomId).emit("scoreUpdate", room.score);
  io.to(room.roomId).emit("gameOver", { winner, reason });

  setTimeout(() => {
    const activePlayers = Object.values(room.players);
    if (activePlayers.length < 2) {
      io.to(room.roomId).emit("resetToWaiting");
      return;
    }
    startRound(room);
  }, 4000);
}

function startRound(room) {
  room.c4.planted = false;
  room.c4.planting = false;
  room.c4.defusing = false;
  room.c4.timer = 30;
  room.matchTimer = 120;
  room.roundActive = true;
  room.bullets = [];

  for (const id of Object.keys(room.players)) {
    const p = room.players[id];
    const sp = getSpawnForTeam(p.team);
    p.x = sp.x;
    p.y = sp.y;
    p.z = sp.z;
    p.rotY = sp.rotY;
    p.hp = 100;
    p.armor = 100;
    p.dead = false;
  }

  io.to(room.roomId).emit("restartRound", room.players);
  io.to(room.roomId).emit("updateMatchTimer", room.matchTimer);

  if (room.matchInterval) clearInterval(room.matchInterval);
  room.matchInterval = setInterval(() => {
    if (!room.roundActive) return;
    if (!room.c4.planted) {
      room.matchTimer -= 1;
      io.to(room.roomId).emit("updateMatchTimer", Math.max(0, room.matchTimer));
      if (room.matchTimer <= 0) {
        endRound(room, "blue", "回合時間結束，藍隊防守成功");
      }
    }
  }, 1000);
}

function checkMaybeStartMatch(room) {
  const count = Object.keys(room.players).length;
  if (count >= 2 && !room.roundActive && !room.countdownTimer) {
    let sec = 3;
    io.to(room.roomId).emit("startCountdown", sec);
    io.to(room.roomId).emit("updateCountdown", sec);
    room.countdownTimer = setInterval(() => {
      sec -= 1;
      if (sec > 0) {
        io.to(room.roomId).emit("updateCountdown", sec);
      } else {
        clearInterval(room.countdownTimer);
        room.countdownTimer = null;
        io.to(room.roomId).emit("updateCountdown", 0);
        io.to(room.roomId).emit("gameStarted");
        startRound(room);
      }
    }, 1000);
  } else if (count < 2) {
    if (room.countdownTimer) {
      clearInterval(room.countdownTimer);
      room.countdownTimer = null;
    }
    room.roundActive = false;
    io.to(room.roomId).emit("resetToWaiting");
  }
}

function startBulletLoop(room) {
  if (room.bulletInterval) return;
  room.bulletInterval = setInterval(() => {
    if (!room.bullets.length) return;
    const nextBullets = [];

    for (const b of room.bullets) {
      b.x += b.dirX * 2.4;
      b.y += b.dirY * 2.4;
      b.z += b.dirZ * 2.4;
      b.life -= 1;

      if (b.life <= 0 || Math.abs(b.x) > 76 || Math.abs(b.z) > 76 || b.y < 0) {
        continue;
      }

      let hitAny = false;
      for (const targetId of Object.keys(room.players)) {
        if (targetId === b.ownerId) continue;
        const target = room.players[targetId];
        const shooter = room.players[b.ownerId];
        if (!target || target.dead || !shooter || target.team === shooter.team) continue;

        const dx = b.x - target.x;
        const dz = b.z - target.z;
        const horizDist = Math.hypot(dx, dz);
        const dy = b.y - target.y;

        const isHead = horizDist <= 0.58 && dy >= 0.35 && dy <= 1.15;
        const isBody = horizDist <= 0.78 && dy >= -0.85 && dy < 0.35;

        if (isHead || isBody) {
          hitAny = true;
          const wCfg = WEAPON_DAMAGE[shooter.weapon] || WEAPON_DAMAGE.g18;
          let dmg = isHead ? wCfg.head : wCfg.body;

          if (target.armor > 0) {
            const absorbed = Math.min(target.armor, Math.round(dmg * 0.35));
            target.armor = Math.max(0, target.armor - absorbed);
            dmg = Math.max(1, dmg - Math.round(absorbed * 0.5));
          }

          target.hp = Math.max(0, target.hp - dmg);
          if (target.hp <= 0) {
            target.dead = true;
          }

          io.to(target.id).emit("damaged", {
            hp: target.hp,
            armor: target.armor,
            headshot: isHead
          });

          io.to(b.ownerId).emit("hitConfirmed", {
            headshot: isHead,
            damage: dmg
          });

          if (target.dead) {
            shooter.kills = (shooter.kills || 0) + 1;
            io.to(b.ownerId).emit("updateKills", shooter.kills);

            const aliveRed = Object.values(room.players).filter(p => p.team === "red" && !p.dead);
            const aliveBlue = Object.values(room.players).filter(p => p.team === "blue" && !p.dead);
            if (room.roundActive) {
              if (aliveRed.length === 0 && !room.c4.planted) {
                endRound(room, "blue", "紅隊全滅");
              } else if (aliveBlue.length === 0) {
                endRound(room, "red", "藍隊全滅");
              }
            }
          }
          break;
        }
      }

      if (!hitAny) {
        nextBullets.push(b);
      }
    }

    room.bullets = nextBullets;
    io.to(room.roomId).emit(
      "updateBullets",
      room.bullets.map(b => ({
        ownerId: b.ownerId,
        x: b.x,
        y: b.y,
        z: b.z
      }))
    );
  }, 30);
}

io.on("connection", (socket) => {
  ensureDefaultRoom();

  socket.on("createRoom", (payload = {}, cb) => {
    const roomId = generateRoomCode();
    const room = createRoomState(roomId, payload.roomName || "");
    rooms.set(roomId, room);
    socket.join(roomId);
    socketToRoom.set(socket.id, roomId);
    startBulletLoop(room);
    if (typeof cb === "function") {
      cb({ ok: true, roomId, roomName: room.roomName });
    }
  });

  socket.on("joinRoom", (payload = {}, cb) => {
    const code = String(payload.roomId || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      if (typeof cb === "function") {
        cb({ ok: false, message: `找不到房號「${code}」` });
      }
      return;
    }
    socket.join(code);
    socketToRoom.set(socket.id, code);
    startBulletLoop(room);
    socket.emit("roomJoined", {
      roomId: room.roomId,
      roomName: room.roomName,
      score: room.score
    });
    if (typeof cb === "function") {
      cb({ ok: true, roomId: room.roomId, roomName: room.roomName });
    }
  });

  socket.on("joinGame", (info = {}) => {
    let roomId = socketToRoom.get(socket.id);
    if (!roomId || !rooms.has(roomId)) {
      const mainRoom = ensureDefaultRoom();
      roomId = mainRoom.roomId;
      socket.join(roomId);
      socketToRoom.set(socket.id, roomId);
    }
    const room = rooms.get(roomId);
    startBulletLoop(room);

    const team = info.team === "blue" ? "blue" : "red";
    const weapon = info.weapon === "ak47" ? "ak47" : "g18";
    const sp = getSpawnForTeam(team);

    room.players[socket.id] = {
      id: socket.id,
      name: String(info.name || "玩家").slice(0, 16),
      team,
      weapon,
      x: sp.x,
      y: sp.y,
      z: sp.z,
      rotY: sp.rotY,
      hp: 100,
      armor: 100,
      kills: 0,
      dead: false
    };

    socket.emit("roomJoined", {
      roomId: room.roomId,
      roomName: room.roomName,
      score: room.score
    });
    socket.emit("currentPlayers", room.players);
    socket.to(room.roomId).emit("newPlayer", room.players[socket.id]);

    if (room.roundActive) {
      socket.emit("gameStarted");
    }
    checkMaybeStartMatch(room);
  });

  socket.on("playerMovement", (pos = {}) => {
    const roomId = socketToRoom.get(socket.id);
    const room = roomId && rooms.get(roomId);
    const p = room && room.players[socket.id];
    if (!p || p.dead) return;
    p.x = Number(pos.x) || 0;
    p.y = Number(pos.y) || 0.9;
    p.z = Number(pos.z) || 0;
    p.rotY = Number(pos.rotY) || 0;
    socket.to(room.roomId).emit("playerMoved", {
      id: socket.id,
      x: p.x,
      y: p.y,
      z: p.z,
      rotY: p.rotY
    });
  });

  socket.on("shoot", (bData = {}) => {
    const roomId = socketToRoom.get(socket.id);
    const room = roomId && rooms.get(roomId);
    const p = room && room.players[socket.id];
    if (!p || p.dead) return;

    room.bullets.push({
      ownerId: socket.id,
      x: Number(bData.x) || p.x,
      y: Number(bData.y) || (p.y + 0.7),
      z: Number(bData.z) || p.z,
      dirX: Number(bData.dirX) || 0,
      dirY: Number(bData.dirY) || 0,
      dirZ: Number(bData.dirZ) || -1,
      life: 45
    });
  });

  socket.on("plantC4", () => {
    const roomId = socketToRoom.get(socket.id);
    const room = roomId && rooms.get(roomId);
    const p = room && room.players[socket.id];
    if (!p || p.dead || p.team !== "red" || room.c4.planted || room.c4.planting) return;

    room.c4.planting = true;
    io.to(room.roomId).emit("c4Planting", "C4：安裝中...");

    setTimeout(() => {
      if (!room.c4.planting || !room.roundActive) return;
      room.c4.planting = false;
      room.c4.planted = true;
      room.c4.timer = 30;
      io.to(room.roomId).emit("c4Planted", room.c4.timer);

      if (room.c4.interval) clearInterval(room.c4.interval);
      room.c4.interval = setInterval(() => {
        if (!room.c4.planted) {
          clearInterval(room.c4.interval);
          room.c4.interval = null;
          return;
        }
        room.c4.timer -= 1;
        io.to(room.roomId).emit("c4Countdown", Math.max(0, room.c4.timer));
        if (room.c4.timer <= 0) {
          clearInterval(room.c4.interval);
          room.c4.interval = null;
          endRound(room, "red", "C4 已引爆");
        }
      }, 1000);
    }, 2000);
  });

  socket.on("defuseC4", () => {
    const roomId = socketToRoom.get(socket.id);
    const room = roomId && rooms.get(roomId);
    const p = room && room.players[socket.id];
    if (!p || p.dead || p.team !== "blue" || !room.c4.planted || room.c4.defusing) return;

    room.c4.defusing = true;
    setTimeout(() => {
      if (!room.c4.planted || !room.roundActive) return;
      room.c4.defusing = false;
      room.c4.planted = false;
      if (room.c4.interval) {
        clearInterval(room.c4.interval);
        room.c4.interval = null;
      }
      io.to(room.roomId).emit("c4Defused");
      endRound(room, "blue", "C4 已成功拆除");
    }, 2000);
  });

  socket.on("disconnect", () => {
    const roomId = socketToRoom.get(socket.id);
    socketToRoom.delete(socket.id);
    if (!roomId || !rooms.has(roomId)) return;
    const room = rooms.get(roomId);
    delete room.players[socket.id];
    socket.to(room.roomId).emit("playerDisconnected", socket.id);

    if (Object.keys(room.players).length === 0 && room.roomId !== "MAIN") {
      clearTimers(room);
      rooms.delete(room.roomId);
    } else {
      checkMaybeStartMatch(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`決命槍戰 server listening on port ${PORT}`);
});
