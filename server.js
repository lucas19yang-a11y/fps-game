const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
app.use(express.static(__dirname));
app.get('*', (req,res)=>res.sendFile(path.join(__dirname,'index.html')));

const players = {};
const bullets = [];
const ROUND_SECONDS = 120;
const C4_SECONDS = 40;
let roundActive = false;
let roundTime = ROUND_SECONDS;
let roundTimer = null;
let c4 = null;
let scores = { red: 0, blue: 0 };

const spawn = { red: {x:-10,y:.9,z:-10}, blue:{x:10,y:.9,z:10} };
const weapons = {
  ak47: { mag:30, damage:25, fireRate:105 },
  g18: { mag:20, damage:22, fireRate:85 }
};

function publicPlayers(){
  const out={}; for(const [id,p] of Object.entries(players)) out[id]={id,name:p.name,team:p.team,weapon:p.weapon,x:p.x,y:p.y,z:p.z,rotY:p.rotY,hp:p.hp,kills:p.kills}; return out;
}
function emitState(){ io.emit('scoreUpdate', scores); io.emit('updateBullets', bullets.map(b=>({ownerId:b.ownerId,x:b.x,y:b.y,z:b.z}))); }
function livingTeam(team){ return Object.values(players).filter(p=>p.team===team && p.hp>0).length; }
function bothTeamsPresent(){ return Object.values(players).some(p=>p.team==='red') && Object.values(players).some(p=>p.team==='blue'); }
function endRound(winner,reason){
  if(!roundActive) return;
  roundActive=false; clearInterval(roundTimer); roundTimer=null;
  scores[winner]++; io.emit('gameOver',{winner,reason}); io.emit('scoreUpdate',scores);
  setTimeout(startRound,5000);
}
function startRound(){
  if(!bothTeamsPresent()) { io.emit('resetToWaiting'); return; }
  c4=null; bullets.length=0; roundActive=true; roundTime=ROUND_SECONDS;
  for(const p of Object.values(players)){ const s=spawn[p.team]||spawn.red; p.x=s.x;p.y=s.y;p.z=s.z;p.hp=100;p.dead=false;p.kills=0; }
  io.emit('restartRound',publicPlayers()); io.emit('gameStarted'); io.emit('updateMatchTimer',roundTime);
  clearInterval(roundTimer);
  roundTimer=setInterval(()=>{
    if(!roundActive)return;
    roundTime--; io.emit('updateMatchTimer',roundTime);
    if(roundTime<=0){ endRound('blue','時間到，防守方勝利'); }
    if(c4 && Date.now()>c4.expires){ endRound('red','C4 爆炸，進攻方勝利'); }
  },1000);
}
function maybeStart(){
  if(!roundActive && bothTeamsPresent()){
    io.emit('startCountdown',3);
    setTimeout(()=>{if(bothTeamsPresent()&&!roundActive){io.emit('updateCountdown',2);setTimeout(()=>{if(bothTeamsPresent()&&!roundActive){io.emit('updateCountdown',1);setTimeout(()=>{if(bothTeamsPresent()&&!roundActive)startRound()},1000)}},1000)}},1000);
  }
}
function hitTest(b,target){
  const dx=b.x-target.x, dz=b.z-target.z;
  return dx*dx+dz*dz < 1.1*1.1 && Math.abs(b.y-(target.y+.9))<1.2;
}

io.on('connection',socket=>{
  socket.on('joinGame',data=>{
    const team=data.team==='blue'?'blue':'red'; const weapon=weapons[data.weapon]?data.weapon:'ak47'; const s=spawn[team];
    players[socket.id]={id:socket.id,name:String(data.name||'玩家').slice(0,16),team,weapon,x:s.x,y:s.y,z:s.z,rotY:0,hp:100,kills:0,dead:false,lastShot:0};
    socket.emit('currentPlayers',publicPlayers()); socket.broadcast.emit('newPlayer',players[socket.id]);
    maybeStart();
  });
  socket.on('playerMovement',d=>{const p=players[socket.id];if(!p||!roundActive||p.hp<=0)return; p.x=Number(d.x)||0;p.y=Number(d.y)||.9;p.z=Number(d.z)||0;p.rotY=Number(d.rotY)||0;socket.broadcast.emit('playerMoved',p);});
  socket.on('shoot',d=>{
    const p=players[socket.id]; if(!p||!roundActive||p.hp<=0)return;
    const w=weapons[p.weapon]||weapons.ak47, now=Date.now(); if(now-p.lastShot<w.fireRate)return; p.lastShot=now;
    const len=Math.hypot(d.dirX||0,d.dirY||0,d.dirZ||0)||1; const dx=(d.dirX||0)/len,dy=(d.dirY||0)/len,dz=(d.dirZ||0)/len;
    bullets.push({ownerId:socket.id,x:Number(d.x)||p.x,y:Number(d.y)||p.y,z:Number(d.z)||p.z,dx,dy,dz,damage:w.damage,ttl:1800});
  });
  socket.on('plantC4',()=>{const p=players[socket.id];if(!p||!roundActive||p.team!=='red'||c4)return; if(Math.hypot(p.x,p.z+35)>4)return; c4={ownerId:socket.id,expires:Date.now()+C4_SECONDS*1000};io.emit('c4Planted');});
  socket.on('defuseC4',()=>{const p=players[socket.id];if(!p||!roundActive||p.team!=='blue'||!c4)return;if(Math.hypot(p.x,p.z+35)>4)return;c4=null;io.emit('c4Defused');});
  socket.on('disconnect',()=>{delete players[socket.id];io.emit('playerDisconnected',socket.id);if(Object.keys(players).length<2){roundActive=false;clearInterval(roundTimer);roundTimer=null;bullets.length=0;io.emit('resetToWaiting');}});
});

setInterval(()=>{
  if(!roundActive){emitState();return;}
  const dt=.033, speed=60;
  for(let i=bullets.length-1;i>=0;i--){
    const b=bullets[i]; b.x+=b.dx*speed*dt;b.y+=b.dy*speed*dt;b.z+=b.dz*speed*dt;b.ttl-=33;
    let remove=b.ttl<=0 || Math.abs(b.x)>76 || Math.abs(b.z)>76;
    if(!remove){
      for(const p of Object.values(players)){
        if(p.id===b.ownerId||p.hp<=0)continue;
        if(p.team===players[b.ownerId]?.team)continue;
        if(hitTest(b,p)){ p.hp=Math.max(0,p.hp-b.damage); io.to(p.id).emit('damaged',p.hp); if(p.hp<=0){p.dead=true;players[b.ownerId].kills++;io.to(b.ownerId).emit('updateKills',players[b.ownerId].kills); if(livingTeam(p.team)===0)endRound(players[b.ownerId].team,'敵方全滅');} else io.to(b.ownerId).emit('hitConfirmed'); remove=true; break; }
      }
    }
    if(remove)bullets.splice(i,1);
  }
  emitState();
},33);

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log(`FPS server listening on ${PORT}`));
