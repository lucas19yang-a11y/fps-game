const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

const rooms = {};

function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return rooms[code] ? generateRoomCode() : code;
}

function createRoom(roomId, hostId, roomName = '') {
    rooms[roomId] = {
        id: roomId,
        name: roomName || `房號 ${roomId}`,
        hostId,
        players: {},
        score: { red: 0, blue: 0 },
        matchTimer: 120,
        matchInterval: null,
        countdownInterval: null,
        c4Planted: false,
        c4Planting: false,
        c4PlantTimeout: null,
        c4Timer: null,
        isMatchRunning: false,
        bullets: []
    };
    return rooms[roomId];
}

function clearRoomTimers(room) {
    if (room.matchInterval) { clearInterval(room.matchInterval); room.matchInterval = null; }
    if (room.countdownInterval) { clearInterval(room.countdownInterval); room.countdownInterval = null; }
    if (room.c4PlantTimeout) { clearTimeout(room.c4PlantTimeout); room.c4PlantTimeout = null; }
    if (room.c4Timer) { clearInterval(room.c4Timer); room.c4Timer = null; }
    room.c4Planted = false;
    room.c4Planting = false;
}

function startServerMatchTimer(room) {
    clearRoomTimers(room);
    room.matchTimer = 120;
    room.isMatchRunning = true;
    room.bullets = [];

    room.matchInterval = setInterval(() => {
        if (!rooms[room.id]) return;
        room.matchTimer--;
        io.to(room.id).emit('updateMatchTimer', room.matchTimer);

        if (room.matchTimer <= 0) {
            endRound(room, 'blue', '時間耗盡，防守方成功守住');
        }
    }, 1000);
}

function endRound(room, winner, reason) {
    if (!room || !room.isMatchRunning) return;
    room.isMatchRunning = false;
    clearRoomTimers(room);
    room.bullets = [];

    if (winner === 'red') room.score.red++;
    if (winner === 'blue') room.score.blue++;

    io.to(room.id).emit('scoreUpdate', room.score);
    io.to(room.id).emit('gameOver', { winner, reason });

    setTimeout(() => {
        if (!rooms[room.id]) return;
        if (Object.keys(room.players).length >= 2) {
            resetAndStartNewRound(room);
        } else {
            io.to(room.id).emit('resetToWaiting');
        }
    }, 5000);
}

function resetAndStartNewRound(room) {
    let index = 0;
    for (const id in room.players) {
        room.players[id].hp = 100;
        room.players[id].armor = 100;
        room.players[id].status = 'active';
        room.players[id].x = (index % 2 === 0) ? -10 : 10;
        room.players[id].y = 0.9;
        room.players[id].z = (index % 2 === 0) ? -10 : 10;
        index++;
    }

    io.to(room.id).emit('restartRound', room.players);
    startServerMatchTimer(room);
}

function startCountdownAndGame(room) {
    if (!room || room.isMatchRunning || room.countdownInterval) return;
    let count = 3;
    io.to(room.id).emit('startCountdown', count);

    room.countdownInterval = setInterval(() => {
        if (!rooms[room.id]) return;
        count--;
        io.to(room.id).emit('updateCountdown', count);
        if (count <= 0) {
            clearInterval(room.countdownInterval);
            room.countdownInterval = null;
            io.to(room.id).emit('gameStarted');
            startServerMatchTimer(room);
        }
    }, 1000);
}

function checkTeamElimination(room) {
    if (!room || !room.isMatchRunning) return;
    let redAlive = 0;
    let blueAlive = 0;

    for (const id in room.players) {
        if (room.players[id].status === 'active') {
            if (room.players[id].team === 'red') redAlive++;
            if (room.players[id].team === 'blue') blueAlive++;
        }
    }

    if (Object.keys(room.players).length >= 2) {
        if (redAlive === 0) {
            endRound(room, 'blue', '防守方成功殲滅所有進攻方！');
        } else if (blueAlive === 0) {
            endRound(room, 'red', '進攻方成功殲滅所有防守方！');
        }
    }
}

function segmentIntersectsBox(p0, p1, minB, maxB) {
    let t0 = 0.0;
    let t1 = 1.0;
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const dz = p1.z - p0.z;

    const checks = [
        [-dx, p0.x - minB.x],
        [dx, maxB.x - p0.x],
        [-dy, p0.y - minB.y],
        [dy, maxB.y - p0.y],
        [-dz, p0.z - minB.z],
        [dz, maxB.z - p0.z]
    ];

    for (let i = 0; i < 6; i++) {
        const p = checks[i][0];
        const q = checks[i][1];
        if (Math.abs(p) < 1e-8) {
            if (q < 0) return false;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return false;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return false;
                if (r < t1) t1 = r;
            }
        }
    }
    return t0 <= t1;
}

setInterval(() => {
    for (const roomId in rooms) {
        const room = rooms[roomId];
        if (!room || !room.isMatchRunning) continue;

        for (let i = room.bullets.length - 1; i >= 0; i--) {
            const b = room.bullets[i];
            const dt = 0.033;
            const bulletSpeed = 90.0;

            const prevPos = { x: b.x, y: b.y, z: b.z };
            const nextPos = {
                x: b.x + b.vx * bulletSpeed * dt,
                y: b.y + b.vy * bulletSpeed * dt,
                z: b.z + b.vz * bulletSpeed * dt
            };

            b.x = nextPos.x;
            b.y = nextPos.y;
            b.z = nextPos.z;
            b.life -= dt;

            if (b.life <= 0) {
                room.bullets.splice(i, 1);
                continue;
            }

            let hit = false;
            for (const id in room.players) {
                const target = room.players[id];
                if (id !== b.ownerId && target.status === 'active') {
                    const headMin = {
                        x: target.x - 0.55,
                        y: target.y + 0.35,
                        z: target.z - 0.55
                    };
                    const headMax = {
                        x: target.x + 0.55,
                        y: target.y + 1.15,
                        z: target.z + 0.55
                    };

                    const bodyMin = {
                        x: target.x - 0.82,
                        y: target.y - 0.95,
                        z: target.z - 0.82
                    };
                    const bodyMax = {
                        x: target.x + 0.82,
                        y: target.y + 0.35,
                        z: target.z + 0.82
                    };

                    const isHeadshot = segmentIntersectsBox(prevPos, nextPos, headMin, headMax);
                    const isBodyHit = !isHeadshot && segmentIntersectsBox(prevPos, nextPos, bodyMin, bodyMax);

                    if (isHeadshot || isBodyHit) {
                        const baseDamage = isHeadshot ? 80 : 25;
                        let incoming = baseDamage;
                        if (typeof target.armor !== 'number') target.armor = 100;
                        if (target.armor > 0) {
                            const armorRatio = isHeadshot ? 0.35 : 0.5;
                            const absorbed = Math.min(target.armor, Math.ceil(incoming * armorRatio));
                            target.armor -= absorbed;
                            incoming -= absorbed;
                        }
                        target.hp -= incoming;

                        io.to(id).emit('damaged', {
                            hp: Math.max(0, target.hp),
                            armor: Math.max(0, target.armor),
                            headshot: isHeadshot
                        });

                        if (room.players[b.ownerId]) {
                            io.to(b.ownerId).emit('hitConfirmed', {
                                headshot: isHeadshot,
                                targetName: target.name || '玩家'
                            });
                        }

                        if (target.hp <= 0) {
                            target.hp = 0;
                            target.status = 'dead';
                            if (room.players[b.ownerId]) {
                                room.players[b.ownerId].kills += 1;
                                io.to(b.ownerId).emit('updateKills', {
                                    kills: room.players[b.ownerId].kills,
                                    headshot: isHeadshot,
                                    targetName: target.name || '玩家'
                                });
                            }
                            checkTeamElimination(room);
                        }
                        hit = true;
                        break;
                    }
                }
            }

            if (hit) {
                room.bullets.splice(i, 1);
            }
        }

        io.to(room.id).emit('updateBullets', room.bullets);
    }
}, 33);

function leaveCurrentRoom(socket) {
    const roomId = socket.data.roomId;
    if (!roomId || !rooms[roomId]) return;

    const room = rooms[roomId];
    delete room.players[socket.id];
    socket.leave(roomId);
    socket.data.roomId = null;

    io.to(roomId).emit('playerDisconnected', socket.id);

    if (Object.keys(room.players).length === 0) {
        clearRoomTimers(room);
        delete rooms[roomId];
        return;
    }

    if (Object.keys(room.players).length < 2) {
        clearRoomTimers(room);
        room.isMatchRunning = false;
        room.bullets = [];
        io.to(roomId).emit('updateBullets', []);
        io.to(roomId).emit('resetToWaiting');
    } else if (room.isMatchRunning) {
        checkTeamElimination(room);
    }
}

io.on('connection', (socket) => {
    console.log(`玩家連線: ${socket.id}`);

    socket.on('createRoom', (data, cb) => {
        leaveCurrentRoom(socket);
        const roomId = generateRoomCode();
        const room = createRoom(roomId, socket.id, (data?.roomName || '').trim());
        socket.join(roomId);
        socket.data.roomId = roomId;

        if (typeof cb === 'function') {
            cb({ ok: true, roomId, roomName: room.name });
        }
    });

    socket.on('joinRoom', (data, cb) => {
        const roomId = (data?.roomId || '').trim().toUpperCase();
        if (!roomId || !rooms[roomId]) {
            if (typeof cb === 'function') cb({ ok: false, message: '找不到此房號，請確認後再試' });
            return;
        }
        leaveCurrentRoom(socket);
        const room = rooms[roomId];
        socket.join(roomId);
        socket.data.roomId = roomId;

        if (typeof cb === 'function') {
            cb({ ok: true, roomId, roomName: room.name });
        }
    });

    socket.on('joinGame', (data) => {
        let roomId = socket.data.roomId;
        if (!roomId || !rooms[roomId]) {
            roomId = generateRoomCode();
            createRoom(roomId, socket.id, '快速對戰房間');
            socket.join(roomId);
            socket.data.roomId = roomId;
        }

        const room = rooms[roomId];
        const count = Object.keys(room.players).length;
        room.players[socket.id] = {
            id: socket.id,
            name: data?.name || '玩家',
            x: (count % 2 === 0) ? -10 : 10,
            y: 0.9,
            z: (count % 2 === 0) ? -10 : 10,
            rotY: 0,
            team: data?.team || 'red',
            weapon: data?.weapon || 'g18',
            hp: 100,
            armor: 100,
            kills: 0,
            status: 'active'
        };

        socket.emit('roomJoined', { roomId: room.id, roomName: room.name, score: room.score });
        socket.emit('currentPlayers', room.players);
        socket.to(room.id).emit('newPlayer', room.players[socket.id]);

        if (Object.keys(room.players).length >= 2 && !room.isMatchRunning) {
            startCountdownAndGame(room);
        }
    });

    socket.on('playerMovement', (movementData) => {
        const roomId = socket.data.roomId;
        const room = roomId && rooms[roomId];
        if (!room || !room.players[socket.id] || room.players[socket.id].status !== 'active') return;

        const p = room.players[socket.id];
        p.x = movementData.x;
        p.y = movementData.y;
        p.z = movementData.z;
        p.rotY = movementData.rotY;
        socket.to(room.id).emit('playerMoved', p);
    });

    socket.on('shoot', (data) => {
        const roomId = socket.data.roomId;
        const room = roomId && rooms[roomId];
        if (!room || !room.isMatchRunning || !room.players[socket.id] || room.players[socket.id].status !== 'active') return;

        const len = Math.hypot(data.dirX, data.dirY, data.dirZ) || 1;
        room.bullets.push({
            ownerId: socket.id,
            x: data.x,
            y: data.y,
            z: data.z,
            vx: data.dirX / len,
            vy: data.dirY / len,
            vz: data.dirZ / len,
            life: 2.0
        });
    });

    socket.on('plantC4', () => {
        const roomId = socket.data.roomId;
        const room = roomId && rooms[roomId];
        if (!room || !room.isMatchRunning || room.c4Planted || room.c4Planting) return;

        room.c4Planting = true;
        io.to(room.id).emit('c4Planting', '紅隊正在安裝 C4（3 秒）...');

        room.c4PlantTimeout = setTimeout(() => {
            room.c4Planting = false;
            if (!rooms[room.id] || !room.isMatchRunning || room.c4Planted) return;

            room.c4Planted = true;
            io.to(room.id).emit('c4Planted', 30);

            let c4TimeLeft = 30;
            room.c4Timer = setInterval(() => {
                if (!rooms[room.id]) return;
                c4TimeLeft--;
                io.to(room.id).emit('c4Countdown', c4TimeLeft);

                if (c4TimeLeft <= 0) {
                    clearInterval(room.c4Timer);
                    room.c4Timer = null;
                    endRound(room, 'red', 'C4 成功引爆！紅隊獲勝！');
                }
            }, 1000);
        }, 3000);
    });

    socket.on('defuseC4', () => {
        const roomId = socket.data.roomId;
        const room = roomId && rooms[roomId];
        if (!room || !room.isMatchRunning || !room.c4Planted) return;

        room.c4Planted = false;
        if (room.c4Timer) { clearInterval(room.c4Timer); room.c4Timer = null; }
        io.to(room.id).emit('c4Defused', true);
    });

    socket.on('disconnect', () => {
        console.log(`玩家斷線: ${socket.id}`);
        leaveCurrentRoom(socket);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`《決命槍戰》伺服器運行於 http://localhost:${PORT}`);
});
