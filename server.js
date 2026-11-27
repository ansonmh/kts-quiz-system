const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);

// 針對 400+ 人高併發與手機鎖屏重連優化心跳參數
const io = new Server(server, {
  cors: { origin: '*' },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ['websocket', 'polling']
});

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const GameState = {
  IDLE: 'IDLE',
  PREVIEW: 'PREVIEW',
  OPEN: 'OPEN',
  REVEAL: 'REVEAL',
  LEADERBOARD: 'LEADERBOARD'
};

let currentState = GameState.IDLE;
let questions = [];
let currentQIndex = -1;
let questionStartTime = 0;
let questionDuration = 20;
let countdownTimer = null;
let remainingSeconds = 20;
let isCurrentQuestionEvaluated = false;

let participants = {};
let currentAnswers = {};

function getSanitizedQuestion() {
  const currentQ = questions[currentQIndex] || null;
  return currentQ ? {
    index: currentQIndex + 1,
    total: questions.length,
    question: currentQ.question,
    options: currentQ.options
  } : null;
}

function broadcastState() {
  io.emit('state_update', {
    state: currentState,
    currentQuestion: getSanitizedQuestion(),
    activeCount: Object.keys(participants).length,
    answeredCount: Object.keys(currentAnswers).length,
    duration: questionDuration,
    remainingSeconds: remainingSeconds
  });
}

function getDistribution() {
  const counts = { A: 0, B: 0, C: 0, D: 0 };
  Object.values(currentAnswers).forEach(ans => {
    if (counts[ans.choice] !== undefined) counts[ans.choice]++;
  });
  return counts;
}

function evaluateCurrentQuestion() {
  if (isCurrentQuestionEvaluated) return;
  isCurrentQuestionEvaluated = true;

  const q = questions[currentQIndex];
  if (!q) return;

  const durationMs = questionDuration * 1000;

  Object.entries(currentAnswers).forEach(([uid, ans]) => {
    const user = participants[uid];
    if (!user) return;

    const isCorrect = ans.choice.trim().toUpperCase() === q.correct.trim().toUpperCase();
    const timeSpentMs = Math.max(0, Math.min(durationMs, ans.timestamp - questionStartTime));

    let roundScore = 0;
    let speedBonus = 0;
    if (isCorrect) {
      // 單題最高 1000 分：500 基礎分 + 最高 500 毫秒級速度獎勵分
      speedBonus = Math.round(500 * (1 - (timeSpentMs / durationMs)));
      roundScore = 500 + Math.max(0, speedBonus);
      user.score += roundScore;
      user.totalTimeSpent += timeSpentMs;
    }

    user.answers[currentQIndex] = {
      choice: ans.choice,
      correct: isCorrect,
      timeSpentSec: (timeSpentMs / 1000).toFixed(2),
      roundScore,
      speedBonus
    };
  });
}

function getLeaderboardData() {
  const list = Object.values(participants);

  // 個人排行榜：取頭 15 名（優先看總分，同分看總作答毫秒數）
  const individualRank = [...list].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.totalTimeSpent - b.totalTimeSpent;
  }).slice(0, 15);

  // 枱號平均分排行榜：取頭 5 名
  const tableStats = {};
  list.forEach(p => {
    if (!tableStats[p.tableNo]) tableStats[p.tableNo] = { totalScore: 0, members: 0 };
    tableStats[p.tableNo].totalScore += p.score;
    tableStats[p.tableNo].members += 1;
  });

  const tableRank = Object.entries(tableStats).map(([tableNo, stat]) => ({
    tableNo,
    avgScore: Math.round(stat.totalScore / stat.members),
    members: stat.members
  })).sort((a, b) => b.avgScore - a.avgScore).slice(0, 5);

  return { individualRank, tableRank };
}

function endQuestion() {
  clearInterval(countdownTimer);
  countdownTimer = null;
  currentState = GameState.REVEAL;
  evaluateCurrentQuestion();
  const q = questions[currentQIndex];

  // 為每位參加者整理個人本題結算結果，供斷線重連或即時顯示使用
  const userResults = {};
  Object.entries(participants).forEach(([uid, u]) => {
    if (u.answers[currentQIndex]) {
      userResults[uid] = {
        ...u.answers[currentQIndex],
        totalScore: u.score
      };
    }
  });

  io.emit('reveal_result', {
    correct: q.correct,
    distribution: getDistribution(),
    userResults
  });
  broadcastState();
}

io.on('connection', (socket) => {
  // 參加者登記 / 斷線自動恢復
  socket.on('register', (data, callback) => {
    const { userId, name, role, gradYear, phone, tableNo } = data;
    if (!userId || !name || !role || !phone || !tableNo) {
      return callback({ success: false, message: '請填寫完整資訊' });
    }
    if (role === '校友' && !gradYear) {
      return callback({ success: false, message: '請填寫畢業年份' });
    }

    if (!participants[userId]) {
      participants[userId] = {
        id: userId,
        name,
        role,
        gradYear: role === '校友' ? gradYear : '-',
        phone,
        tableNo,
        score: 0,
        totalTimeSpent: 0,
        answers: {}
      };
    }

    socket.userId = userId;
    socket.join('participants');

    // 回傳目前完整狀態，確保手機重連後畫面立即同步
    callback({
      success: true,
      user: participants[userId],
      currentState: {
        state: currentState,
        currentQuestion: getSanitizedQuestion(),
        duration: questionDuration,
        remainingSeconds,
        myCurrentChoice: currentAnswers[userId] ? currentAnswers[userId].choice : null
      }
    });
    broadcastState();
  });

  // 參加者主動同步狀態（例如手機鎖屏解鎖後）
  socket.on('sync_state', () => {
    const uid = socket.userId;
    socket.emit('state_update', {
      state: currentState,
      currentQuestion: getSanitizedQuestion(),
      activeCount: Object.keys(participants).length,
      answeredCount: Object.keys(currentAnswers).length,
      duration: questionDuration,
      remainingSeconds,
      myCurrentChoice: (uid && currentAnswers[uid]) ? currentAnswers[uid].choice : null,
      myTotalScore: (uid && participants[uid]) ? participants[uid].score : 0
    });
  });

  socket.on('submit_answer', (choice) => {
    if (currentState !== GameState.OPEN) return;
    if (!socket.userId || !participants[socket.userId]) return;

    currentAnswers[socket.userId] = {
      choice,
      timestamp: Date.now()
    };

    io.emit('answer_stats', {
      answeredCount: Object.keys(currentAnswers).length,
      activeCount: Object.keys(participants).length
    });
  });

  socket.on('admin_command', (cmd) => {
    switch (cmd.action) {
      case 'PREVIEW_QUESTION':
        clearInterval(countdownTimer);
        if (cmd.index >= 0 && cmd.index < questions.length) {
          currentQIndex = cmd.index;
          currentState = GameState.PREVIEW;
          currentAnswers = {};
          isCurrentQuestionEvaluated = false;
          broadcastState();
        }
        break;

      case 'START_TIMER':
        if (currentState === GameState.PREVIEW || currentState === GameState.OPEN) {
          currentState = GameState.OPEN;
          questionDuration = cmd.duration || 20;
          remainingSeconds = questionDuration;
          questionStartTime = Date.now();
          currentAnswers = {};
          isCurrentQuestionEvaluated = false;

          broadcastState();
          io.emit('timer_start', { duration: questionDuration });

          clearInterval(countdownTimer);
          countdownTimer = setInterval(() => {
            remainingSeconds--;
            io.emit('timer_tick', { remaining: remainingSeconds });

            if (remainingSeconds <= 0) {
              endQuestion();
            }
          }, 1000);
        }
        break;

      case 'FORCE_STOP':
        if (currentState === GameState.OPEN) {
          endQuestion();
        }
        break;

      case 'SHOW_LEADERBOARD':
        clearInterval(countdownTimer);
        currentState = GameState.LEADERBOARD;
        io.emit('show_leaderboard_data', getLeaderboardData());
        broadcastState();
        break;

      case 'RESET_GAME':
        clearInterval(countdownTimer);
        currentState = GameState.IDLE;
        currentQIndex = -1;
        currentAnswers = {};
        isCurrentQuestionEvaluated = false;
        Object.values(participants).forEach(p => {
          p.score = 0;
          p.totalTimeSpent = 0;
          p.answers = {};
        });
        broadcastState();
        break;
    }
  });

  socket.on('import_questions', (list, callback) => {
    if (!Array.isArray(list) || list.length === 0) {
      return callback({ success: false, message: '題目格式錯誤' });
    }
    questions = list;
    currentQIndex = -1;
    currentState = GameState.IDLE;
    currentAnswers = {};
    isCurrentQuestionEvaluated = false;
    broadcastState();
    callback({ success: true, count: questions.length });
  });

  socket.on('disconnect', () => {
    broadcastState();
  });
});

// 導出完整參加者名單及成績 (CSV)
app.get('/api/export', (req, res) => {
  const users = Object.values(participants);
  users.sort((a, b) => b.score - a.score || a.totalTimeSpent - b.totalTimeSpent);

  let csv = '\uFEFF排名,獎項級別,姓名,參加者身份,畢業年份,聯絡電話,枱號,總得分,總作答耗時(秒)\n';
  users.forEach((u, idx) => {
    const rank = idx + 1;
    let award = '參與獎';
    if (rank === 1) award = '冠軍';
    else if (rank === 2) award = '亞軍';
    else if (rank === 3) award = '季軍';
    else if (rank <= 13) award = '優異獎 (頭13名)';

    csv += `${rank},"${award}","${u.name}","${u.role || '校友'}","${u.gradYear || '-'}","${u.phone || ''}","${u.tableNo}",${u.score},${(u.totalTimeSpent / 1000).toFixed(2)}\n`;
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="KTS65_Participants_And_Results.csv"');
  res.send(csv);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`KTS 65th Gala Quiz Server running on port ${PORT}`);
});