const express = require('express');
const http = require('http');
const os = require('os');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const PORT = process.env.PORT || 3000;
// 正式游戏最少 4 人；本地自测可启动：MIN_PLAYERS=2 node server.js (Windows PowerShell: $env:MIN_PLAYERS=2; node server.js)
const MIN_PLAYERS = Math.max(2, Number(process.env.MIN_PLAYERS) || 4);
const NIGHT_HOUR_MS = Math.max(4000, Number(process.env.NIGHT_HOUR_MS) || 9000);

const rooms = new Map(); // 纯内存存储，无需数据库

const rollDie = () => Math.floor(Math.random() * 6) + 1;
const genRoomCode = () => {
  let code;
  do {
    code = Math.floor(1000 + Math.random() * 9000).toString();
  } while (rooms.has(code));
  return code;
};

/**
 * 核心：防作弊视图裁剪器（战争迷雾）
 * 根据玩家身份与当前阶段，只下发其“应该看到”的信息
 */
function buildPlayerView(room, viewerId) {
  const me = room.players.find(p => p.id === viewerId);
  if (!me) return null;

  const isResult = room.phase === 'RESULT';
  const isNightHour = room.phase === 'NIGHT_HOUR';
  const amIAwake = isNightHour && me.dice.includes(room.currentHour);

  const awakePlayers = isNightHour
    ? room.players.filter(p => p.dice.includes(room.currentHour))
    : [];

  // 独醒查验资格：5人及以上 + 仅1人醒来 + 本人是贪睡鼠 + 本小时未查验过
  const canPeek = Boolean(
    amIAwake &&
    room.players.length >= 5 &&
    awakePlayers.length === 1 &&
    me.role === 'SLEEPYHEAD' &&
    !room.peeks.some(pk => pk.hour === room.currentHour && pk.by === me.id)
  );

  // 奶酪是否可见（大盗未偷，或偷窃时间晚于当前小时）
  const cheeseStillHere = room.cheeseStolenAt === null || room.cheeseStolenAt > room.currentHour;

  // 共犯相认可见列表（严格按 5-8 人规则）
  let knownAllies = [];
  if (['ACCOMPLICE', 'VOTE'].includes(room.phase)) {
    const n = room.players.length;
    const isThief = me.role === 'THIEF';
    const isAcc = room.accomplices.includes(me.id);

    if (isThief) {
      knownAllies = room.accomplices.map(id => ({ id, tag: '共犯' }));
    } else if (isAcc) {
      if (n === 5 || n === 6 || n === 8) {
        const thief = room.players.find(p => p.role === 'THIEF');
        if (thief) knownAllies.push({ id: thief.id, tag: '大盗' });
        if (n === 8) {
          room.accomplices
            .filter(id => id !== me.id)
            .forEach(id => knownAllies.push({ id, tag: '共犯' }));
        }
      } else if (n === 7) {
        // 7人局：共犯只互认，不知道大盗是谁
        room.accomplices
          .filter(id => id !== me.id)
          .forEach(id => knownAllies.push({ id, tag: '共犯(大盗未知)' }));
      }
    }
  }

  return {
    roomCode: room.code,
    hostId: room.hostId,
    minPlayers: MIN_PLAYERS,
    phase: room.phase,
    currentHour: room.currentHour,
    announcement: room.announcement,
    me: {
      id: me.id,
      name: me.name,
      role: me.role,
      dice: me.dice,
      ready: me.ready,
      votedFor: me.votedFor,
      amIAwake,
      canPeek,
      canSteal: amIAwake && me.role === 'THIEF' && room.cheeseStolenAt === null,
      needPickAccomplice:
        room.phase === 'ACCOMPLICE' &&
        me.role === 'THIEF' &&
        room.accomplices.length < room.targetAccompliceCount,
      targetAccompliceCount: room.targetAccompliceCount,
      myPeekResults: room.peeks.filter(pk => pk.by === me.id),
      knownAllies,
    },
    nightStatus: amIAwake
      ? {
          cheeseStillHere,
          awakeCount: awakePlayers.length,
        }
      : null,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      online: Boolean(p.socketId),
      ready: p.ready,
      hasVoted: Boolean(p.votedFor),
      ...(isResult ? { role: p.role, dice: p.dice, isAccomplice: room.accomplices.includes(p.id) } : {}),
    })),
    result: isResult ? room.result : null,
  };
}

/** 向房间内每个在线玩家推送专属脱敏状态 */
function broadcastRoom(room) {
  room.lastActive = Date.now();
  room.players.forEach(p => {
    if (p.socketId) {
      io.to(p.socketId).emit('state_update', buildPlayerView(room, p.id));
    }
  });
}

function clearRoomTimer(room) {
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
}

/** 推进夜晚 1 -> 6 点状态机 */
function advanceNightHour(room) {
  clearRoomTimer(room);

  // 如果上一小时大盗已经醒完最后一次却忘了点“偷奶酪”，自动偷走防止死锁
  if (room.currentHour > 0 && room.cheeseStolenAt === null) {
    const thief = room.players.find(p => p.role === 'THIEF');
    if (thief) {
      const maxThiefHour = Math.max(...thief.dice);
      if (room.currentHour >= maxThiefHour) {
        room.cheeseStolenAt = room.currentHour;
        room.timeline.push(`${room.currentHour}点：大盗（${thief.name}）顺走了奶酪`);
      }
    }
  }

  // 5人局自动检测同点共犯
  if (room.currentHour > 0 && room.players.length === 5) {
    const thief = room.players.find(p => p.role === 'THIEF');
    if (thief && thief.dice.includes(room.currentHour)) {
      room.players.forEach(p => {
        if (p.role === 'SLEEPYHEAD' && p.dice.includes(room.currentHour) && !room.accomplices.includes(p.id)) {
          room.accomplices.push(p.id);
          room.timeline.push(`${room.currentHour}点：${p.name} 与大盗同点醒来，成为共犯`);
        }
      });
    }
  }

  // 判断是否走完 6 点
  if (room.currentHour >= 6) {
    enterAccompliceOrVote(room);
    return;
  }

  room.currentHour += 1;
  room.announcement = `现在是 ${room.currentHour} 点，摇到 ${room.currentHour} 点的玩家请睁眼`;
  broadcastRoom(room);

  room.timer = setTimeout(() => advanceNightHour(room), NIGHT_HOUR_MS);
}

/** 6 点结束：进入共犯选人/确认，或直接天亮 */
function enterAccompliceOrVote(room) {
  const n = room.players.length;
  // 目标共犯数：<=4人=0；5-6人=1；7-8人=2
  room.targetAccompliceCount = n <= 4 ? 0 : n <= 6 ? 1 : 2;

  if (room.targetAccompliceCount === 0) {
    startDayVote(room);
    return;
  }

  room.phase = 'ACCOMPLICE';
  if (room.accomplices.length < room.targetAccompliceCount) {
    room.announcement = `6点结束，请大盗睁眼，在手机上选择 ${room.targetAccompliceCount} 名共犯`;
  } else {
    room.announcement = '共犯已产生，请确认手机上的同伙信息，5秒后天亮';
    room.timer = setTimeout(() => startDayVote(room), 10000);
  }
  broadcastRoom(room);
}

function startDayVote(room) {
  clearRoomTimer(room);
  room.phase = 'VOTE';
  room.announcement = '天亮了！请所有人睁眼，开始自由讨论并投票指认奶酪大盗';
  broadcastRoom(room);
}

function finishGame(room) {
  clearRoomTimer(room);
  room.phase = 'RESULT';

  const tally = {};
  room.players.forEach(p => {
    if (p.votedFor) tally[p.votedFor] = (tally[p.votedFor] || 0) + 1;
  });
  const maxVotes = Math.max(0, ...Object.values(tally));
  const topVotedIds = Object.keys(tally).filter(id => tally[id] === maxVotes);
  const thief = room.players.find(p => p.role === 'THIEF');

  // 规则：最高票包含大盗（含平票）即贪睡鼠阵营胜
  const sleepyheadsWin = Boolean(thief && topVotedIds.includes(thief.id));

  room.announcement = sleepyheadsWin ? '投票结束，贪睡鼠阵营获胜！' : '投票结束，奶酪大盗成功逃脱！';
  room.result = {
    winner: sleepyheadsWin ? 'SLEEPYHEADS' : 'THIEF',
    topVotedIds,
    tally,
    cheeseStolenAt: room.cheeseStolenAt,
    timeline: room.timeline,
  };
  broadcastRoom(room);
}

io.on('connection', socket => {
  // 创建或加入房间（用客户端持久化 playerId 实现无感断线重连）
  socket.on('join_room', ({ roomCode, playerId, name }, cb = () => {}) => {
    if (!playerId) return cb({ ok: false, msg: '缺少玩家标识' });
    const cleanName = (name || '').trim().slice(0, 12);

    let room;
    if (!roomCode || !roomCode.trim()) {
      const code = genRoomCode();
      room = {
        code,
        hostId: playerId,
        phase: 'LOBBY',
        currentHour: 0,
        announcement: '',
        players: [],
        cheeseStolenAt: null,
        accomplices: [],
        targetAccompliceCount: 0,
        peeks: [],
        timeline: [],
        timer: null,
        result: null,
        lastActive: Date.now(),
      };
      rooms.set(code, room);
    } else {
      room = rooms.get(roomCode.trim());
      if (!room) return cb({ ok: false, msg: '房间不存在或已过期' });
    }

    let player = room.players.find(p => p.id === playerId);
    if (player) {
      player.socketId = socket.id;
      if (cleanName) player.name = cleanName;
    } else {
      if (room.phase !== 'LOBBY') return cb({ ok: false, msg: '游戏已开始，无法中途加入' });
      if (room.players.length >= 8) return cb({ ok: false, msg: '房间已满（最多8人）' });
      player = {
        id: playerId,
        socketId: socket.id,
        name: cleanName || `鼠鼠${room.players.length + 1}`,
        role: null,
        dice: [],
        ready: false,
        votedFor: null,
      };
      room.players.push(player);
    }

    socket.data = { roomCode: room.code, playerId };
    broadcastRoom(room);
    cb({ ok: true, roomCode: room.code });
  });

  // 主动退出房间（仅大厅阶段直接移除，并自动移交房主）
  socket.on('leave_room', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room) return;
    const pid = socket.data.playerId;

    if (room.phase === 'LOBBY') {
      room.players = room.players.filter(p => p.id !== pid);
      if (room.players.length === 0) {
        clearRoomTimer(room);
        rooms.delete(room.code);
        return;
      }
      if (room.hostId === pid) {
        room.hostId = room.players[0].id;
      }
    } else {
      const p = room.players.find(pl => pl.id === pid);
      if (p) p.socketId = null;
    }
    socket.data = {};
    broadcastRoom(room);
  });

  // 房主发牌 & 摇骰子
  socket.on('start_game', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.hostId !== socket.data.playerId) return;
    if (room.players.length < MIN_PLAYERS) return;

    clearRoomTimer(room);
    room.phase = 'PREPARE';
    room.currentHour = 0;
    room.cheeseStolenAt = null;
    room.accomplices = [];
    room.peeks = [];
    room.timeline = [];
    room.result = null;

    const thiefIdx = Math.floor(Math.random() * room.players.length);
    const diceCount = room.players.length === 4 ? 2 : 1; // 4人局双骰规则

    room.players.forEach((p, idx) => {
      p.role = idx === thiefIdx ? 'THIEF' : 'SLEEPYHEAD';
      p.dice = Array.from({ length: diceCount }, rollDie);
      p.ready = false;
      p.votedFor = null;
    });

    room.announcement = '身份和点数已发放，请各自私密查看后点击准备';
    broadcastRoom(room);
  });

  // 玩家点击准备（全员准备后自动入夜）
  socket.on('player_ready', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'PREPARE') return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    if (!me || me.ready) return;
    me.ready = true;

    if (room.players.every(p => p.ready)) {
      room.phase = 'NIGHT_HOUR';
      room.announcement = '天黑请闭眼，3秒后开始播报时间';
      broadcastRoom(room);
      room.timer = setTimeout(() => advanceNightHour(room), 3500);
    } else {
      broadcastRoom(room);
    }
  });

  // 夜晚操作：大盗偷奶酪
  socket.on('steal_cheese', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'NIGHT_HOUR' || room.cheeseStolenAt !== null) return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    if (!me || me.role !== 'THIEF' || !me.dice.includes(room.currentHour)) return;

    room.cheeseStolenAt = room.currentHour;
    room.timeline.push(`${room.currentHour}点：大盗（${me.name}）偷走了奶酪`);
    broadcastRoom(room);
  });

  // 夜晚操作：独醒贪睡鼠偷看某人点数
  socket.on('peek_player', ({ targetId }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'NIGHT_HOUR') return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    const target = room.players.find(p => p.id === targetId);
    if (!me || !target || target.id === me.id) return;

    const awake = room.players.filter(p => p.dice.includes(room.currentHour));
    if (room.players.length < 5 || awake.length !== 1 || awake[0].id !== me.id || me.role !== 'SLEEPYHEAD') return;
    if (room.peeks.some(pk => pk.hour === room.currentHour && pk.by === me.id)) return;

    room.peeks.push({
      hour: room.currentHour,
      by: me.id,
      targetId: target.id,
      targetName: target.name,
      targetDice: target.dice,
    });
    room.timeline.push(`${room.currentHour}点：${me.name} 独醒，偷看了 ${target.name}（${target.dice.join('/')}点）`);
    broadcastRoom(room);
  });

  // 大盗选择共犯
  socket.on('pick_accomplices', ({ targetIds }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'ACCOMPLICE') return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    if (!me || me.role !== 'THIEF') return;

    const validIds = [...new Set(targetIds || [])].filter(
      id => id !== me.id && room.players.some(p => p.id === id)
    );
    if (validIds.length !== room.targetAccompliceCount) return;

    room.accomplices = validIds;
    const names = validIds.map(id => room.players.find(p => p.id === id).name).join('、');
    room.timeline.push(`共犯阶段：大盗选择了 ${names} 作为共犯`);
    room.announcement = '共犯已选定，请相关玩家在手机确认身份，6秒后天亮';
    broadcastRoom(room);

    room.timer = setTimeout(() => startDayVote(room), 10000);
  });

  // 白天投票
  socket.on('cast_vote', ({ targetId }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'VOTE') return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    if (!me || !room.players.some(p => p.id === targetId)) return;

    me.votedFor = targetId;
    if (room.players.every(p => p.votedFor)) {
      finishGame(room);
    } else {
      broadcastRoom(room);
    }
  });

  // 返回大厅再来一局
  socket.on('back_to_lobby', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.hostId !== socket.data.playerId) return;
    clearRoomTimer(room);
    room.phase = 'LOBBY';
    room.announcement = '';
    room.players.forEach(p => {
      p.ready = false;
      p.votedFor = null;
    });
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room) return;
    const player = room.players.find(p => p.id === socket.data.playerId);
    if (player && player.socketId === socket.id) {
      player.socketId = null;
      broadcastRoom(room);
    }
  });
});

// 定时清理超过 6 小时无活动的闲置房间
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.lastActive > 6 * 60 * 60 * 1000) {
      clearRoomTimer(room);
      rooms.delete(code);
    }
  }
}, 30 * 60 * 1000);

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

server.listen(PORT, () => {
  console.log(`\n🧀 奶酪大盗 H5 联机服务已启动！`);
  console.log(`   本机访问:   http://localhost:${PORT}`);
  console.log(`   局域网访问: http://${getLanIp()}:${PORT}`);
  console.log(`   最少人数:   ${MIN_PLAYERS} 人\n`);
});
