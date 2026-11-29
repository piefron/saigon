const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingInterval: 10000,       // ping mỗi 10s
  pingTimeout: 25000,        // 25s không phản hồi mới coi là rớt mạng (chịu được tab nền/mạng chập chờn)
  maxHttpBufferSize: 1e5     // chặn gói tin quá lớn
});

// Tự tìm đúng file Index.html / index.html (tránh lỗi hoa/thường trên Linux/Render)
function resolveHtmlFile() {
  for (const name of ["Index.html", "index.html", "saigon.html"]) {
    const fullPath = path.join(__dirname, name);
    if (fs.existsSync(fullPath)) return fullPath;
  }
  return path.join(__dirname, "Index.html");
}
app.get(["/", "/Index.html", "/index.html"], (req, res) => res.sendFile(resolveHtmlFile()));
app.get("/healthz", (req, res) => res.type("text").send("ok")); // cho Render/UptimeRobot ping giữ server thức
// Không dùng express.static(__dirname) nữa để không lộ server.js / package.json ra ngoài.

// ================== TRẠNG THÁI NGƯỜI CHƠI ==================
const TICK_MS = 66;          // ~15 lần/giây gửi vị trí gộp
const SNAPSHOT_MS = 2000;    // 2s gửi danh sách đầy đủ: vừa là "nhịp tim" vừa tự sửa lỗi lệch
const MAX_PLAYERS = 80;
const players = new Map();   // socket.id -> player

const CFG_KEYS = ["name", "gender", "bodyType", "hairStyle", "hairColor", "skinColor", "eyeStyle",
  "topStyle", "bottomStyle", "shoeStyle", "outfitColor", "bottomColor", "shoeColor", "hatType", "capColor"];

function cleanCfg(c) {
  if (!c || typeof c !== "object") return null;
  const out = {};
  for (const k of CFG_KEYS) {
    if (typeof c[k] === "string") out[k] = c[k].slice(0, k === "name" ? 24 : 32);
  }
  return Object.keys(out).length ? out : null;
}
const clampNum = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);
const r2 = (n) => Math.round(n * 100) / 100;

function newPlayer() {
  return {
    instanceId: null, x: 0, y: 0, z: 2, rotY: 0, speed: 0, riding: false, posture: "stand",
    room: "out", bubble: "", cfg: null, cfgSig: "", lastUpdate: 0, lastChat: 0, dirty: false,
    petId: null,      // thú cưng đang dắt
    held: "",         // đồ ăn / đồ uống đang cầm (coffee, tea, milktea, coke, skewer, banhmi)
    fs: "",           // trạng thái câu cá: "", "waiting", "biting"
    wy: 0             // độ chênh mặt nước so với chân nhân vật (để vẽ phao đúng độ cao)
  };
}
function fullView(id, p) {
  return {
    id, clientInstanceId: p.instanceId, x: r2(p.x), y: r2(p.y), z: r2(p.z), rotY: r2(p.rotY),
    speedRatio: p.speed, isRiding: p.riding, posture: p.posture, room: p.room,
    inCathedral: p.room === "cath", inBitexco: p.room.startsWith("btx"),
    bubbleText: p.bubble, charConfig: p.cfg,
    petId: p.petId, held: p.held, fs: p.fs, wy: p.wy
  };
}
function snapshot() {
  const out = {};
  for (const [id, p] of players) out[id] = fullView(id, p);
  return out;
}
function removePlayer(id) {
  if (players.delete(id)) io.emit("player_left", id);
}

io.on("connection", (socket) => {
  // Người mới nhận ngay danh sách đang online. Chưa tạo nhân vật cho tới khi họ thật sự vào thế giới
  // (trước đây vừa kết nối là hiện "bóng ma" ở điểm xuất phát dù đang ở màn hình tạo nhân vật).
  socket.emit("state", snapshot());

  socket.on("player_update", (data) => {
    try {
      if (!data || typeof data !== "object") return;
      const now = Date.now();
      let p = players.get(socket.id);
      let isNew = false;
      if (!p) {
        if (players.size >= MAX_PLAYERS) return;
        p = newPlayer();
        players.set(socket.id, p);
        isNew = true;
      }
      if (!isNew && now - p.lastUpdate < 30) return; // chống spam
      p.lastUpdate = now;

      const x = clampNum(data.x, -600, 600), y = clampNum(data.y, -10, 500), z = clampNum(data.z, -600, 600);
      if (x !== null) p.x = x;
      if (y !== null) p.y = y;
      if (z !== null) p.z = z;
      const rot = clampNum(data.rotY, -100, 100);
      if (rot !== null) p.rotY = rot;
      const sp = clampNum(data.speedRatio, 0, 1);
      if (sp !== null) p.speed = r2(sp);
      p.riding = Boolean(data.isRiding);
      if (typeof data.posture === "string") p.posture = data.posture.slice(0, 16);
      if (typeof data.room === "string") p.room = data.room.slice(0, 24);
      else p.room = data.inBitexco ? "btx" : data.inCathedral ? "cath" : "out";
      if (typeof data.bubbleText === "string") p.bubble = data.bubbleText.slice(0, 100);

      // Thú cưng, đồ ăn/uống đang cầm, cần câu: trước đây server bỏ rơi các trường này nên người chơi khác không thấy
      if (data.petId === null || typeof data.petId === "string") {
        p.petId = data.petId ? data.petId.replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 32) || null : null;
      }
      if (typeof data.held === "string") p.held = data.held.replace(/[^a-z_]/g, "").slice(0, 16);
      if (typeof data.fs === "string") p.fs = (data.fs === "waiting" || data.fs === "biting") ? data.fs : "";
      const wy = clampNum(data.wy, -20, 20);
      if (wy !== null) p.wy = r2(wy);

      // Cùng một tab/trình duyệt kết nối lại (socket id mới) => bỏ bản cũ, KHÔNG xoá bản mới
      if (typeof data.clientInstanceId === "string") {
        const iid = data.clientInstanceId.slice(0, 64);
        if (p.instanceId !== iid) {
          p.instanceId = iid;
          for (const [oid, op] of players) {
            if (oid !== socket.id && op.instanceId === iid) removePlayer(oid);
          }
        }
      }

      let cfgChanged = false;
      const cfg = cleanCfg(data.charConfig);
      if (cfg) {
        const sig = JSON.stringify(cfg);
        if (sig !== p.cfgSig) { p.cfg = cfg; p.cfgSig = sig; cfgChanged = true; }
      }

      p.dirty = true;
      if ((isNew || cfgChanged) && p.cfg) socket.broadcast.emit("player_joined", fullView(socket.id, p));
    } catch (err) {
      console.error("player_update lỗi:", err && err.message);
    }
  });

  // Chat: bong bóng chỉ hiện trên đầu ĐÚNG người gửi (senderId)
  socket.on("chat_message", (payload) => {
    try {
      const p = players.get(socket.id);
      if (!p || !payload || typeof payload.text !== "string") return;
      const now = Date.now();
      if (now - p.lastChat < 400) return;
      p.lastChat = now;
      const text = payload.text.trim().slice(0, 100);
      if (!text) return;
      const sender = typeof payload.sender === "string" && payload.sender.trim() ? payload.sender.trim().slice(0, 24) : "Player";
      socket.broadcast.emit("chat_message", { senderId: socket.id, clientInstanceId: p.instanceId, sender, text });
    } catch (err) {
      console.error("chat_message lỗi:", err && err.message);
    }
  });

  // Người chơi quay về màn hình tạo nhân vật (vẫn đang kết nối) => gỡ khỏi bản đồ
  socket.on("player_leave", () => removePlayer(socket.id));

  // Chỉ xoá đúng socket vừa rớt (bản cũ lỗi: xoá nhầm cả bản mới khi kết nối lại => mất người vĩnh viễn)
  socket.on("disconnect", () => removePlayer(socket.id));
});

// Gửi vị trí gộp ~15Hz, chỉ những ai có thay đổi, dạng gọn (không kèm ngoại hình, có kèm pet / đồ cầm / cần câu)
setInterval(() => {
  const moves = [];
  for (const [id, p] of players) {
    if (!p.dirty) continue;
    p.dirty = false;
    moves.push([id, r2(p.x), r2(p.y), r2(p.z), r2(p.rotY), p.speed, p.riding ? 1 : 0, p.posture, p.room, p.bubble,
      p.petId, p.held, p.fs, p.wy]);
  }
  if (moves.length) io.volatile.emit("moves", moves);
}, TICK_MS);

// Nhịp tim 2s: danh sách đầy đủ => người đứng yên KHÔNG bao giờ biến mất, và client tự đồng bộ lại nếu lỡ gói
setInterval(() => {
  if (players.size) io.emit("state", snapshot());
}, SNAPSHOT_MS);

process.on("uncaughtException", (err) => console.error("uncaughtException:", err));
process.on("unhandledRejection", (err) => console.error("unhandledRejection:", err));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Sai Gon Chill server đang chạy tại cổng ${PORT}`);
});
