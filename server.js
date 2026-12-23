const express = require('express');
const http = require('http');
const os = require('os');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// 禁止缓存 HTML，避免重新部署后手机/微信加载旧版页面导致前后端版本错位
app.use(express.static('public', {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  },
}));

const PORT = process.env.PORT || 3000;
// 5-8人标准版默认最少 5 人；测试时可设置环境变量 MIN_PLAYERS=2
const MIN_PLAYERS = Math.max(2, Number(process.env.MIN_PLAYERS) || 5);
const DEFAULT_NIGHT_HOUR_MS = Math.max(6000, Number(process.env.NIGHT_HOUR_MS) || 14000);
const NIGHT_INTRO_MS = 4500;
const CLOSE_EYES_MS = 4500;          // 每点播报“请闭眼”后的缓冲时间（含语音约1.8秒 + 安静闭眼约2.7秒）
const ACCOMPLICE_CLOSING_MS = 8500;  // 帮凶确认播报“大家请闭眼”后的缓冲时间，确保语音完整播完再天亮
const ALLOWED_DURATIONS = [10000, 14000, 18000];

const rooms = new Map(); // 纯内存存储，无需数据库

const rollDie = () => Math.floor(Math.random() * 6) + 1;
const genRoomCode = () => {
  let code;
  do {
    code = Math.floor(1000 + Math.random() * 9000).toString();
  } while (rooms.has(code));
  return code;
};

function setAnnouncement(room, text) {
  room.announcement = text;
  room.announcementId = (room.announcementId || 0) + 1;
}

function setPhaseTimer(room, durationMs, fn) {
  clearRoomTimer(room);
  room.phaseDurationMs = durationMs;
  room.phaseEndsAt = Date.now() + durationMs;
  room.timer = setTimeout(() => {
    room.phaseDurationMs = 0;
    room.phaseEndsAt = 0;
    fn();
  }, durationMs);
}

function clearRoomTimer(room) {
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }
  room.phaseDurationMs = 0;
  room.phaseEndsAt = 0;
}

/**
 * 核心：防作弊视图裁剪器（战争迷雾）
 * 严格按玩家身份与阶段下发其“应该看到”的信息
 */
function buildPlayerView(room, viewerId) {
  const me = room.players.find(p => p.id === viewerId);
  if (!me) return null;

  const isResult = room.phase === 'RESULT';
  const isNightHour = room.phase === 'NIGHT_HOUR';
  const amIAwake = isNightHour && me.die === room.currentHour;

  const awakePlayers = isNightHour
    ? room.players.filter(p => p.die === room.currentHour)
    : [];

  const awakeOthers = amIAwake
    ? awakePlayers.filter(p => p.id !== me.id).map(p => ({ id: p.id, name: p.name }))
    : [];

  // 独醒查验资格：仅本人醒来 + 本人是贪睡鼠 + 本小时未查验过
  const canPeek = Boolean(
    amIAwake &&
    awakePlayers.length === 1 &&
    me.role === 'SLEEPYHEAD' &&
    !room.peeks.some(pk => pk.hour === room.currentHour && pk.by === me.id)
  );

  // 当前小时是否发生盗窃（大盗在此小时自动偷走奶酪）
  const stolenThisHour = room.cheeseStolenAt === room.currentHour;
  // 在本小时醒来前奶酪是否就已经不在了
  const stolenEarlier = room.cheeseStolenAt !== null && room.cheeseStolenAt < room.currentHour;
  const thief = room.players.find(p => p.role === 'THIEF');

  // 本人目击抓现行记录（仅推送给亲眼目击者）
  const myWitnesses = room.witnesses.filter(w => w.viewerId === me.id);

  // 大盗专属回顾：自己偷奶酪时有哪些同醒目击者（仅推送给大盗本人）
  const thiefWitnesses =
    me.role === 'THIEF' && room.cheeseStolenAt !== null
      ? room.witnesses.map(w => {
          const wp = room.players.find(p => p.id === w.viewerId);
          return {
            id: w.viewerId,
            name: wp ? wp.name : '未知',
            hour: w.hour,
          };
        })
      : [];

  // 帮凶相认信息（大盗确认后、以及白天投票页展示；严格按 5-8 人规则）
  let knownAllies = [];
  if (['ACCOMPLICE_CLOSING', 'VOTE'].includes(room.phase)) {
    const n = room.players.length;
    const isThief = me.role === 'THIEF';
    const isAcc = room.accomplices.includes(me.id);

    if (isThief) {
      knownAllies = room.accomplices.map(id => ({ id, tag: '帮凶' }));
    } else if (isAcc) {
      if (n <= 6 || n === 8) {
        // 5/6/8人局：帮凶知道大盗是谁（8人局同时互认另一名帮凶）
        if (thief) knownAllies.push({ id: thief.id, tag: '奶酪大盗' });
        if (n === 8) {
          room.accomplices
            .filter(id => id !== me.id)
            .forEach(id => knownAllies.push({ id, tag: '同伙帮凶' }));
        }
      } else if (n === 7) {
        // 7人局：两名帮凶仅互认，不知道大盗是谁
        room.accomplices
          .filter(id => id !== me.id)
          .forEach(id => knownAllies.push({ id, tag: '同伙帮凶（大盗未知）' }));
      }
    }
  }

  return {
    roomCode: room.code,
    hostId: room.hostId,
    minPlayers: MIN_PLAYERS,
    nightHourMs: room.nightHourMs,
    phase: room.phase,
    currentHour: room.currentHour,
    announcement: room.announcement,
    announcementId: room.announcementId,
    phaseDurationMs: room.phaseDurationMs,
    phaseRemainingMs: room.phaseEndsAt ? Math.max(0, room.phaseEndsAt - Date.now()) : 0,
    me: {
      id: me.id,
      name: me.name,
      role: me.role,
      die: me.die,
      ready: me.ready,
      votedFor: me.votedFor,
      amIAwake,
      canPeek,
      needPickAccomplice:
        room.phase === 'ACCOMPLICE' &&
        me.role === 'THIEF' &&
        !room.accompliceConfirmed,
      targetAccompliceCount: room.targetAccompliceCount,
      myPeekResults: room.peeks.filter(pk => pk.by === me.id),
      myWitnesses,
      thiefWitnesses,
      knownAllies,
    },
    nightStatus: amIAwake
      ? {
          awakeCount: awakePlayers.length,
          awakeOthers,
          stolenThisHour,
          stolenEarlier,
          cheeseStillHere: !stolenThisHour && !stolenEarlier,
          witnessedThief: stolenThisHour && me.role === 'SLEEPYHEAD' && thief
            ? { id: thief.id, name: thief.name }
            : null,
        }
      : null,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      online: Boolean(p.socketId),
      ready: p.ready,
      hasVoted: Boolean(p.votedFor),
      ...(isResult ? { role: p.role, die: p.die, isAccomplice: room.accomplices.includes(p.id) } : {}),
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

/** 开始某一个夜晚小时（1 -> 6 点） */
function startNightHour(room, hour) {
  room.phase = 'NIGHT_HOUR';
  room.currentHour = hour;

  const awakePlayers = room.players.filter(p => p.die === hour);
  const thief = room.players.find(p => p.role === 'THIEF');

  // 5-8人单骰标准规则：大盗在自己的点数醒来时自动偷走奶酪（杜绝拖延卡Bug）
  if (thief && thief.die === hour && room.cheeseStolenAt === null) {
    room.cheeseStolenAt = hour;
    const witnesses = awakePlayers.filter(p => p.id !== thief.id);
    if (witnesses.length > 0) {
      witnesses.forEach(w => {
        room.witnesses.push({
          hour,
          viewerId: w.id,
          thiefId: thief.id,
          thiefName: thief.name,
        });
      });
      const wNames = witnesses.map(w => w.name).join('、');
      room.timeline.push(`${hour}点：大盗（${thief.name}）偷走了奶酪，被同醒的 ${wNames} 撞见！`);
    } else {
      room.timeline.push(`${hour}点：大盗（${thief.name}）独自醒来，悄无声息地偷走了奶酪`);
    }
  } else if (awakePlayers.length > 1) {
    const names = awakePlayers.map(p => p.name).join('、');
    room.timeline.push(`${hour}点：${names} 同点醒来（互相确认未偷窃）`);
  }

  setAnnouncement(room, `现在是 ${hour} 点，摇到 ${hour} 点的玩家请睁眼`);
  setPhaseTimer(room, room.nightHourMs, () => enterHourClosing(room));
  broadcastRoom(room);
}

/** 每点结束后的闭眼缓冲（防上一点未闭眼、下一点先睁眼撞车） */
function enterHourClosing(room) {
  room.phase = 'NIGHT_CLOSING';
  setAnnouncement(room, `${room.currentHour} 点结束，请闭眼`);
  setPhaseTimer(room, CLOSE_EYES_MS, () => {
    if (room.currentHour < 6) {
      startNightHour(room, room.currentHour + 1);
    } else {
      enterAccomplicePhase(room);
    }
  });
  broadcastRoom(room);
}

/** 6点闭眼缓冲结束：统一进入大盗手动选帮凶阶段（5-6人选1名，7-8人选2名） */
function enterAccomplicePhase(room) {
  clearRoomTimer(room);
  const n = room.players.length;
  // 5-6人选1名，7-8人选2名（兼容2-4人测试：2人=0，3-4人=1）
  room.targetAccompliceCount = n <= 2 ? 0 : n <= 6 ? 1 : 2;

  if (room.targetAccompliceCount === 0) {
    startDayVote(room);
    return;
  }

  room.phase = 'ACCOMPLICE';
  room.accompliceConfirmed = false;
  setAnnouncement(room, `请奶酪大盗睁眼，在手机上选择 ${room.targetAccompliceCount} 名帮凶并点击确认`);
  broadcastRoom(room);
}

/** 帮凶确认完毕 -> 播报请闭眼并缓冲 -> 天亮 */
function startDayVote(room) {
  clearRoomTimer(room);
  room.phase = 'VOTE';
  setAnnouncement(room, '天亮了，请所有人睁眼！大家先各自按住手机确认身份，再开始讨论');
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

  setAnnouncement(room, sleepyheadsWin ? '投票结束，贪睡鼠阵营获胜！' : '投票结束，奶酪大盗阵营获胜！');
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
  // 创建或加入房间（用持久化 playerId 实现断线重连）
  socket.on('join_room', ({ roomCode, playerId, name }, cb = () => {}) => {
    if (!playerId) return cb({ ok: false, msg: '缺少玩家标识' });
    const cleanName = (name || '').trim().slice(0, 12);

    let room;
    if (!roomCode || !roomCode.trim()) {
      const code = genRoomCode();
      room = {
        code,
        hostId: playerId,
        nightHourMs: DEFAULT_NIGHT_HOUR_MS,
        phase: 'LOBBY',
        currentHour: 0,
        announcement: '',
        announcementId: 0,
        phaseDurationMs: 0,
        phaseEndsAt: 0,
        players: [],
        cheeseStolenAt: null,
        accomplices: [],
        accompliceConfirmed: false,
        targetAccompliceCount: 0,
        peeks: [],
        witnesses: [],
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
        die: null,
        ready: false,
        votedFor: null,
      };
      room.players.push(player);
    }

    socket.data = { roomCode: room.code, playerId };
    broadcastRoom(room);
    cb({ ok: true, roomCode: room.code });
  });

  // 房主调节每点操作时长（10s / 14s / 18s）
  socket.on('set_night_duration', ({ ms }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'LOBBY' || room.hostId !== socket.data.playerId) return;
    if (!ALLOWED_DURATIONS.includes(Number(ms))) return;
    room.nightHourMs = Number(ms);
    broadcastRoom(room);
  });

  // 主动退出房间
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

  // 房主发牌 & 摇单颗骰子
  socket.on('start_game', () => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.hostId !== socket.data.playerId) return;
    if (room.players.length < MIN_PLAYERS) return;

    clearRoomTimer(room);
    room.phase = 'PREPARE';
    room.currentHour = 0;
    room.cheeseStolenAt = null;
    room.accomplices = [];
    room.accompliceConfirmed = false;
    room.targetAccompliceCount = 0;
    room.peeks = [];
    room.witnesses = [];
    room.timeline = [];
    room.result = null;

    const thiefIdx = Math.floor(Math.random() * room.players.length);
    room.players.forEach((p, idx) => {
      p.role = idx === thiefIdx ? 'THIEF' : 'SLEEPYHEAD';
      p.die = rollDie(); // 5-8人标准单骰
      p.ready = false;
      p.votedFor = null;
    });

    setAnnouncement(room, '身份和点数已发放，请各自按住卡片查看后点击准备');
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
      room.phase = 'NIGHT_INTRO';
      setAnnouncement(room, '天黑请闭眼，即将开始播报时间');
      setPhaseTimer(room, NIGHT_INTRO_MS, () => startNightHour(room, 1));
      broadcastRoom(room);
    } else {
      broadcastRoom(room);
    }
  });

  // 夜晚操作：独醒贪睡鼠偷看某人点数
  socket.on('peek_player', ({ targetId }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'NIGHT_HOUR') return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    const target = room.players.find(p => p.id === targetId);
    if (!me || !target || target.id === me.id) return;

    const awake = room.players.filter(p => p.die === room.currentHour);
    if (awake.length !== 1 || awake[0].id !== me.id || me.role !== 'SLEEPYHEAD') return;
    if (room.peeks.some(pk => pk.hour === room.currentHour && pk.by === me.id)) return;

    room.peeks.push({
      hour: room.currentHour,
      by: me.id,
      targetId: target.id,
      targetName: target.name,
      targetDie: target.die,
    });
    room.timeline.push(`${room.currentHour}点：${me.name} 独醒，偷看了 ${target.name}（${target.die}点）`);
    broadcastRoom(room);
  });

  // 帮凶阶段：大盗手动选择帮凶并点击确认结束
  socket.on('pick_accomplices', ({ targetIds }) => {
    const room = rooms.get(socket.data?.roomCode);
    if (!room || room.phase !== 'ACCOMPLICE' || room.accompliceConfirmed) return;
    const me = room.players.find(p => p.id === socket.data.playerId);
    if (!me || me.role !== 'THIEF') return;

    const validIds = [...new Set(targetIds || [])].filter(
      id => id !== me.id && room.players.some(p => p.id === id)
    );
    if (validIds.length !== room.targetAccompliceCount) return;

    room.accomplices = validIds;
    room.accompliceConfirmed = true;
    room.phase = 'ACCOMPLICE_CLOSING';

    const names = validIds.map(id => room.players.find(p => p.id === id).name).join('、');
    room.timeline.push(`帮凶阶段：大盗选择了 ${names} 作为帮凶`);

    setAnnouncement(room, '帮凶已确认，大家请闭眼');
    setPhaseTimer(room, ACCOMPLICE_CLOSING_MS, () => startDayVote(room));
    broadcastRoom(room);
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
  console.log(`\n🧀 奶酪大盗 H5 v2.1 联机服务已启动！`);
  console.log(`   本机访问:   http://localhost:${PORT}`);
  console.log(`   局域网访问: http://${getLanIp()}:${PORT}`);
  console.log(`   最少人数:   ${MIN_PLAYERS} 人（5-8人标准单骰版）\n`);
});
