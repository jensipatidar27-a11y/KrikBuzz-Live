import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import { WebSocketServer } from "ws";
import http from "http";

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

const JWT_SECRET = process.env.JWT_SECRET || "krikbuzz-secret";
const PORT = process.env.PORT || 3000;

// ---------- In-Memory DB ----------
let users = []; // {id, username, password, role}
let userId = 1;

let match = {
  id: "demo",
  teamA: "India",
  teamB: "Australia",
  status: "live",
  currentInnings: 1,
  balls: [], // {seq, over, ballInOver, batsman, bowler, runs, isWicket, commentary, timestamp}
  totalRuns: 0,
  wickets: 0,
  oversBowled: 0,
  runRate: 0,
  nextSeq: 1,
  predictions: [], // {userId, username, over, bucket, pointsAwarded, settled}
  chat: [], // {id, userId, username, message, timestamp}
  chatRate: {}, // userId -> [timestamps]
  currentOverRuns: 0,
  currentOverBalls: 0,
  pendingPredictionOver: 1,
};

const playersA = ["Rohit", "Gill", "Kohli", "Iyer", "Rahul", "Hardik"];
const playersB = ["Head", "Warner", "Smith", "Maxwell", "Stoinis", "Cummins"];
const bowlers = ["Starc", "Hazlewood", "Cummins", "Zampa"];

// ---------- Helpers ----------
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "No token" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { return res.status(401).json({ error: "Invalid token" }); }
}
function adminOnly(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin only" });
  next();
}
function makeToken(u) {
  return jwt.sign({ id: u.id, username: u.username, role: u.role }, JWT_SECRET, { expiresIn: "7d" });
}
function aiCommentary(ball) {
  if (ball.isWicket) return `WICKET! ${ball.bowler} strikes! ${ball.batsman} departs for ${ball.runs} in over ${ball.over}.`;
  if (ball.runs === 6) return `SIX! ${ball.batsman} launches ${ball.bowler} over long-on! Huge hit in over ${ball.over}.`;
  if (ball.runs === 4) return `FOUR! Beautiful timing from ${ball.batsman}, pierces the gap off ${ball.bowler}.`;
  if (ball.runs === 0) return `Dot ball. ${ball.bowler} keeps it tight to ${ball.batsman}. Pressure building.`;
  return `${ball.runs} run${ball.runs > 1 ? "s" : ""} to ${ball.batsman} off ${ball.bowler}. Good running.`;
}
function updateScore() {
  const totalBalls = match.balls.length;
  match.oversBowled = Math.floor(totalBalls / 6) + (totalBalls % 6) / 10;
  // For display like 3.2 overs
  const overs = Math.floor(totalBalls / 6) + (totalBalls % 6) * 0.1;
  match.oversBowled = Math.round(overs * 10) / 10;
  const fullOvers = totalBalls / 6;
  match.runRate = fullOvers > 0 ? +(match.totalRuns / fullOvers).toFixed(2) : 0;
}

// ---------- Health ----------
app.get("/api/health", (req, res) => res.json({ status: "ok" }));

// ---------- Auth ----------
app.post("/api/auth/signup", (req, res) => {
  const { username, password, role } = req.body;
  if (!username || !password) return res.status(400).json({ error: "username and password required" });
  if (users.find(u => u.username === username)) return res.status(400).json({ error: "User exists" });
  const u = { id: userId++, username, password, role: role === "admin" ? "admin" : "fan" };
  users.push(u);
  const token = makeToken(u);
  res.json({ token, user: { id: u.id, username: u.username, role: u.role } });
});

app.post("/api/auth/login", (req, res) => {
  const { username, password } = req.body;
  const u = users.find(x => x.username === username && x.password === password);
  if (!u) return res.status(401).json({ error: "Invalid credentials" });
  const token = makeToken(u);
  res.json({ token, user: { id: u.id, username: u.username, role: u.role } });
});

// ---------- Matches ----------
app.get("/api/matches", (req, res) => {
  res.json([{
    id: match.id, teamA: match.teamA, teamB: match.teamB, status: match.status,
    score: `${match.totalRuns}/${match.wickets}`, overs: match.oversBowled, runRate: match.runRate
  }]);
});

app.get("/api/matches/:id", (req, res) => {
  if (req.params.id !== "demo") return res.status(404).json({ error: "Match not found" });
  res.json({
    id: match.id, teamA: match.teamA, teamB: match.teamB, status: match.status,
    totalRuns: match.totalRuns, wickets: match.wickets, overs: match.oversBowled,
    runRate: match.runRate, ballsCount: match.balls.length
  });
});

app.get("/api/matches/:id/balls", (req, res) => {
  if (req.params.id !== "demo") return res.status(404).json({ error: "Match not found" });
  const since = parseInt(req.query.since || "0");
  const balls = match.balls.filter(b => b.seq > since);
  res.json(balls);
});

// ---------- Predictions ----------
app.post("/api/matches/:id/predictions", auth, (req, res) => {
  const { over, bucket } = req.body;
  if (![1,2,3].includes(bucket) && !["0-5","6-10","11+"].includes(bucket)) {
    // Accept both formats
    if (!bucket) return res.status(400).json({ error: "bucket required: 0-5, 6-10, 11+" });
  }
  let normBucket = bucket;
  if (bucket === 1) normBucket = "0-5";
  if (bucket === 2) normBucket = "6-10";
  if (bucket === 3) normBucket = "11+";

  const currentOver = Math.floor(match.balls.length / 6) + 1;
  // Must predict for upcoming over
  if (over !== currentOver && over !== currentOver + 0) {
    // Allow if over is current or next, else reject to follow rule "before over starts"
    if (over < currentOver) return res.status(400).json({ error: "Over already started" });
  }
  const exists = match.predictions.find(p => p.userId === req.user.id && p.over === over);
  if (exists) return res.status(400).json({ error: "Already predicted for this over" });

  const p = { userId: req.user.id, username: req.user.username, over, bucket: normBucket, pointsAwarded: 0, settled: false };
  match.predictions.push(p);
  res.json(p);
});

app.get("/api/matches/:id/leaderboard", (req, res) => {
  const map = {};
  for (let p of match.predictions) {
    if (!map[p.username]) map[p.username] = { username: p.username, points: 0, correct: 0 };
    map[p.username].points += p.pointsAwarded;
    if (p.pointsAwarded === 10) map[p.username].correct++;
  }
  const lb = Object.values(map).sort((a,b) => b.points - a.points);
  res.json(lb);
});

// ---------- Chat ----------
const BAD_WORDS = ["fuck", "bitch", "shit", "bastard", "madarchod", "chutiya", "behenchod", "mc", "bc"];
function isToxic(text) {
  const low = text.toLowerCase();
  return BAD_WORDS.some(w => low.includes(w));
}

app.post("/api/matches/:id/chat", auth, (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: "message required" });

  // Rate limit: 5 per 10 sec
  const now = Date.now();
  const arr = (match.chatRate[req.user.id] || []).filter(t => now - t < 10000);
  if (arr.length >= 5) return res.status(429).json({ error: "Rate limit: 5 messages per 10 seconds" });
  arr.push(now);
  match.chatRate[req.user.id] = arr;

  if (isToxic(message)) return res.status(422).json({ error: "Message blocked: inappropriate content" });

  const msg = { id: Date.now(), userId: req.user.id, username: req.user.username, message, timestamp: now };
  match.chat.push(msg);
  broadcast({ type: "chat", ...msg });
  res.json(msg);
});

app.get("/api/matches/:id/chat", (req, res) => {
  res.json(match.chat.slice(-50));
});

// ---------- Ask the Match (AI) ----------
app.post("/api/matches/:id/ask", auth, (req, res) => {
  const { question } = req.body;
  if (!question) return res.status(400).json({ error: "question required" });
  const q = question.toLowerCase();

  // Only use real numbers from match state - never invent
  let answer = "";
  if (q.includes("score") || q.includes("kitna")) {
    answer = `${match.teamA} are ${match.totalRuns}/${match.wickets} in ${match.oversBowled} overs. Run rate is ${match.runRate}.`;
  } else if (q.includes("top") || q.includes("scorer") || q.includes("best") || q.includes("batsman")) {
    // Calculate real top scorer from balls
    const runsBy = {};
    for (let b of match.balls) runsBy[b.batsman] = (runsBy[b.batsman] || 0) + b.runs;
    const top = Object.entries(runsBy).sort((a,b) => b[1]-a[1])[0];
    if (top) answer = `Top scorer so far is ${top[0]} with ${top[1]} runs. Total team score is ${match.totalRuns}/${match.wickets}.`;
    else answer = `Match just started, no runs yet. Score is 0/0.`;
  } else if (q.includes("wicket")) {
    answer = `${match.wickets} wickets have fallen. Total score is ${match.totalRuns}/${match.wickets} in ${match.oversBowled} overs.`;
  } else if (q.includes("run rate") || q.includes("rate")) {
    answer = `Current run rate is ${match.runRate} runs per over. Score is ${match.totalRuns}/${match.wickets}.`;
  } else if (q.includes("over") || q.includes("balls")) {
    answer = `${match.balls.length} balls have been bowled. Score is ${match.totalRuns}/${match.wickets} in ${match.oversBowled} overs.`;
  } else if (q.includes("predict") || q.includes("leader")) {
    answer = `Check the leaderboard for predictions. Current score is ${match.totalRuns}/${match.wickets}.`;
  } else {
    answer = `Current score is ${match.teamA} ${match.totalRuns}/${match.wickets} in ${match.oversBowled} overs (Run Rate: ${match.runRate}). Ask me about score, top scorer, wickets, or run rate.`;
  }
  res.json({ answer });
});

// ---------- Admin: Add Ball Manually ----------
app.post("/api/matches/:id/balls", auth, adminOnly, (req, res) => {
  const ball = createBall(req.body);
  res.json(ball);
});

// ---------- Ball Simulation ----------
function settleOverPredictions(overNumber, runsInOver) {
  let actualBucket = runsInOver <= 5 ? "0-5" : runsInOver <= 10 ? "6-10" : "11+";
  for (let p of match.predictions) {
    if (p.over === overNumber && !p.settled) {
      p.settled = true;
      if (p.bucket === actualBucket) p.pointsAwarded = 10;
      else {
        // Adjacent bucket = 3 points
        const order = ["0-5", "6-10", "11+"];
        const diff = Math.abs(order.indexOf(p.bucket) - order.indexOf(actualBucket));
        p.pointsAwarded = diff === 1 ? 3 : 0;
      }
    }
  }
}

let wss;
function broadcast(obj) {
  if (!wss) return;
  const data = JSON.stringify(obj);
  wss.clients.forEach(c => { if (c.readyState === 1) c.send(data); });
}

function createBall(manual) {
  const seq = match.nextSeq++;
  const totalBefore = match.balls.length;
  const over = Math.floor(totalBefore / 6) + 1;
  const ballInOver = (totalBefore % 6) + 1;

  let runs, isWicket;
  if (manual) {
    runs = manual.runs ?? 1;
    isWicket = !!manual.isWicket;
  } else {
    const r = Math.random();
    if (r < 0.35) runs = 0;
    else if (r < 0.60) runs = 1;
    else if (r < 0.70) runs = 2;
    else if (r < 0.82) runs = 4;
    else if (r < 0.90) runs = 6;
    else if (r < 0.95) runs = 3;
    else runs = 1;
    isWicket = Math.random() < 0.07;
  }

  const batsman = playersA[match.wickets % playersA.length];
  const bowler = bowlers[Math.floor(totalBefore / 6) % bowlers.length];

  const ball = {
    seq, over, ballInOver, batsman, bowler,
    runs, isWicket, runsInOverSoFar: match.currentOverRuns + runs,
    commentary: "", timestamp: Date.now()
  };
  ball.commentary = aiCommentary(ball);

  match.balls.push(ball);
  match.totalRuns += runs;
  if (isWicket) match.wickets += 1;
  match.currentOverRuns += runs;
  match.currentOverBalls++;

  if (match.currentOverBalls >= 6) {
    settleOverPredictions(over, match.currentOverRuns);
    match.currentOverRuns = 0;
    match.currentOverBalls = 0;
  }
  updateScore();

  const payload = {
    type: "ball", seq: ball.seq, over: ball.over, ballInOver: ball.ballInOver,
    batsman: ball.batsman, bowler: ball.bowler, runs: ball.runs,
    isWicket: ball.isWicket, commentary: ball.commentary,
    score: `${match.totalRuns}/${match.wickets}`, totalRuns: match.totalRuns,
    wickets: match.wickets, overs: match.oversBowled, runRate: match.runRate,
    timestamp: ball.timestamp
  };
  broadcast(payload);
  return payload;
}

// Auto ball every 3 seconds - demo never stops
setInterval(() => { createBall(null); }, 3000);

// ---------- Server + WebSocket ----------
const server = http.createServer(app);
wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const since = parseInt(url.searchParams.get("since") || "0");
  // Send missed balls on reconnect
  const missed = match.balls.filter(b => b.seq > since);
  for (let b of missed) {
    ws.send(JSON.stringify({
      type: "ball", seq: b.seq, over: b.over, ballInOver: b.ballInOver,
      batsman: b.batsman, bowler: b.bowler, runs: b.runs, isWicket: b.isWicket,
      commentary: b.commentary, score: `${match.totalRuns}/${match.wickets}`,
      totalRuns: match.totalRuns, wickets: match.wickets, overs: match.oversBowled, runRate: match.runRate
    }));
  }
  ws.send(JSON.stringify({ type: "connected", matchId: "demo", score: `${match.totalRuns}/${match.wickets}` }));
});

server.listen(PORT, () => console.log(`Krikbuzz Live running on http://localhost:${PORT}`));