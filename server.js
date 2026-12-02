const path = require("path");
const fs = require("fs");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { monitorEventLoopDelay } = require("perf_hooks");

const app = express();
app.disable("x-powered-by");   // không khoe đang chạy Express
app.set("trust proxy", true);  // Render đứng sau proxy: lấy đúng giao thức / IP thật
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (req.headers["x-forwarded-proto"] === "https") res.setHeader("Strict-Transport-Security", "max-age=15552000");
  next();
});
const server = http.createServer(app);

// ================== BẢO MẬT KẾT NỐI ==================
// Chỉ nhận kết nối realtime từ chính trang game này (cùng tên miền) hoặc từ tên miền bạn khai trong ALLOWED_ORIGINS
// (ví dụ: ALLOWED_ORIGINS=https://tengame.com,https://www.tengame.com). Người chơi bình thường không thấy khác biệt gì.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;                                   // yêu cầu cùng nguồn không gửi Origin
  try {
    const u = new URL(origin);
    if (u.host === req.headers.host) return true;             // trang game do chính server này phục vụ
    if (ALLOWED_ORIGINS.includes(u.origin)) return true;
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return true; // chạy thử trên máy
  } catch (_) { /* Origin lạ: từ chối */ }
  return false;
}
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS : false, methods: ["GET", "POST"] },
  allowRequest: (req, cb) => cb(null, originAllowed(req)),
  pingInterval: 10000,       // ping mỗi 10s
  pingTimeout: 25000,        // 25s không phản hồi mới coi là rớt mạng (chịu được tab nền/mạng chập chờn)
  maxHttpBufferSize: 2e4     // chặn gói tin quá lớn (dữ liệu hợp lệ chỉ vài trăm byte)
});

const MAX_CONN_PER_IP = 10;                 // đủ rộng cho cả nhà / quán net dùng chung một IP
const ipCount = new Map();
function clientIp(socket) {
  const xf = socket.handshake.headers["x-forwarded-for"];
  const raw = typeof xf === "string" && xf ? xf.split(",")[0].trim() : socket.handshake.address;
  return String(raw || "?").slice(0, 64);
}
// bỏ ký tự điều khiển, ký tự vô hình và ký tự đảo chiều chữ (dùng để giả mạo tên / chat); vẫn giữ nguyên chữ, emoji, dấu < >
const stripBad = (str) => String(str).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");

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
// --- Sức chứa & tối ưu cho gói máy chủ yếu (Render free) ---
// MAX_PLAYERS: số người tối đa cùng chơi online. Người đến sau được xếp hàng chờ và tự vào khi có chỗ.
// Gói mạnh hơn thì tăng bằng biến môi trường MAX_PLAYERS trên Render, không cần sửa code.
const MAX_PLAYERS = Math.max(2, Number(process.env.MAX_PLAYERS) || 50);
const MAX_QUEUE = 200;       // hàng chờ tối đa
const VIEW_IN = 140;         // mét: chỉ gửi cho nhau những người chơi trong tầm này (cùng "phòng")
const VIEW_OUT = 170;        // ra khỏi tầm này mới ngừng gửi (tránh nhấp nháy ở mép)
// Nhịp gửi vị trí tự giãn khi đông người (client nội suy mượt nên người chơi không thấy khác biệt)
const tickDelay = () => (overloaded ? 150 : players.size <= 20 ? 66 : players.size <= 35 ? 90 : 120);
const snapshotDelay = () => (players.size <= 20 ? 2000 : players.size <= 35 ? 4000 : 6000);
const players = new Map();   // socket.id -> player
const waiting = [];          // hàng chờ vào thế giới (socket.id theo thứ tự đến)
const waitMeta = new Map();  // socket.id -> { t: lần cuối thấy, lastNote: lần cuối báo "đang đông" }

// Đo độ trễ vòng lặp: nếu máy chủ bắt đầu quá tải thì tạm ngừng nhận thêm người mới để người đang chơi không bị giật
const lagMon = monitorEventLoopDelay({ resolution: 20 });
lagMon.enable();
let overloaded = false;
setInterval(() => {
  const p99 = lagMon.percentile(99) / 1e6; // ms
  lagMon.reset();
  if (!overloaded && players.size >= 10 && p99 > 200) overloaded = true;      // vài người chơi một mình không bao giờ bị chặn
  else if (overloaded && (players.size < 10 || p99 < 100)) overloaded = false;
}, 3000);

const CFG_KEYS = ["name", "gender", "bodyType", "hairStyle", "hairColor", "skinColor", "eyeStyle",
  "topStyle", "bottomStyle", "shoeStyle", "outfitColor", "bottomColor", "shoeColor", "hatType", "capColor"];

const COLOR_KEYS = new Set(["hairColor", "skinColor", "outfitColor", "bottomColor", "shoeColor", "capColor"]);
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const STYLE_RE = /^[A-Za-z0-9_\-]{1,32}$/;
function cleanCfg(c) {
  if (!c || typeof c !== "object") return null;
  const out = {};
  for (const k of CFG_KEYS) {
    if (typeof c[k] !== "string") continue;
    if (k === "name") { const n = stripBad(c[k]).trim().slice(0, 24); if (n) out[k] = n; }
    else if (COLOR_KEYS.has(k)) { if (HEX_RE.test(c[k])) out[k] = c[k]; }      // màu phải là mã hex
    else if (STYLE_RE.test(c[k])) out[k] = c[k];                                  // kiểu tóc/áo/quần... chỉ gồm chữ, số, gạch
  }
  return Object.keys(out).length ? out : null;
}
const clampNum = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);
const r2 = (n) => Math.round(n * 100) / 100;

function newPlayer() {
  return {
    sock: null, seen: new Set(), key: "",   // sock: kết nối của người này; seen: những ai họ đang nhìn thấy; key: để biết có thay đổi thật không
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
// Người chơi `rp` có nhìn thấy `p` không: cùng phòng, và nếu ở ngoài trời thì phải trong tầm nhìn
function inView(rp, p, wasSeen) {
  if (!p.cfg || rp.room !== p.room) return false;
  if (rp.room !== "out") return true;                       // trong nhà thờ / sảnh: toạ độ cục bộ, người chơi ở gần nhau
  return Math.hypot(rp.x - p.x, rp.z - p.z) <= (wasSeen ? VIEW_OUT : VIEW_IN);
}
// Danh sách những người `rp` đang thấy (và cập nhật tập "đã thấy")
function snapshotFor(rp) {
  const out = {}, nowSeen = new Set();
  for (const [id, p] of players) {
    if (p === rp) continue;
    if (inView(rp, p, rp.seen.has(id))) { out[id] = fullView(id, p); nowSeen.add(id); }
  }
  rp.seen = nowSeen;
  return out;
}
const moveTuple = (id, p) => [id, r2(p.x), r2(p.y), r2(p.z), r2(p.rotY), p.speed, p.riding ? 1 : 0, p.posture, p.room, p.bubble,
  p.petId, p.held, p.fs, p.wy];

// ================== HÀNG CHỜ VÀO THẾ GIỚI ==================
const hasRoom = () => players.size < MAX_PLAYERS && !overloaded;
function dropWaiting(id) {
  const i = waiting.indexOf(id);
  if (i >= 0) waiting.splice(i, 1);
  waitMeta.delete(id);
}
// Trả { ok:true } nếu được vào ngay; ngược lại xếp hàng và báo "máy chủ đang đông, vui lòng chờ"
function tryAdmit(socket, now) {
  const id = socket.id;
  const inQueue = waiting.includes(id);
  if (hasRoom() && (waiting.length === 0 || waiting[0] === id)) { dropWaiting(id); return { ok: true, wasWaiting: inQueue }; }
  const full = !inQueue && waiting.length >= MAX_QUEUE;
  if (!inQueue && !full) waiting.push(id);
  const meta = waitMeta.get(id) || { t: now, lastNote: 0 };
  meta.t = now;
  waitMeta.set(id, meta);
  if (now - meta.lastNote >= 3000) {
    meta.lastNote = now;
    socket.emit("server_busy", { position: waiting.indexOf(id) + 1, queue: waiting.length, online: players.size, max: MAX_PLAYERS, full });
  }
  return { ok: false };
}
// ================== VẬT PHẨM BỎ RA ĐẤT (Túi Đồ) ==================
// Máy chủ giữ danh sách vật phẩm đang nằm trên đất để: (1) người mới vào thấy ngay, (2) chỉ MỘT người nhặt được mỗi món.
const WORLD_ITEM_TYPES = new Set(["bike", "skate", "rod", "food", "pet", "fish"]);
const WORLD_ITEM_MAX = 120;
const WORLD_ITEM_PER_PLAYER = 30;
const WORLD_ITEM_TTL_MS = 15 * 60 * 1000;
const ITEM_REACH = 9;                         // khoảng cách tối đa (mét) từ người chơi tới vật phẩm khi bỏ / nhặt (dư để bù trễ mạng)
const ITEM_ID_RE = /^wi_[a-z0-9]{3,24}$/;
const ITEM_KEY_RE = /^[A-Za-z0-9_\-]{1,32}$/;
const worldItems = new Map();                 // id -> { id, type, key, n, x, z, from, t }

function cleanItem(d) {
  if (!d || typeof d !== "object") return null;
  if (typeof d.id !== "string" || !ITEM_ID_RE.test(d.id)) return null;
  if (typeof d.type !== "string" || !WORLD_ITEM_TYPES.has(d.type)) return null;
  if (typeof d.key !== "string" || !ITEM_KEY_RE.test(d.key)) return null;
  const x = clampNum(d.x, -600, 600), z = clampNum(d.z, -600, 600);
  if (x === null || z === null) return null;
  const n = Math.round(clampNum(d.n, 1, 200) || 1);
  const from = typeof d.from === "string" ? d.from.replace(/[\u0000-\u001f<>]/g, "").slice(0, 24) : "";
  return { id: d.id, type: d.type, key: d.key, n, x: r2(x), z: r2(z), from };
}
const itemView = (it) => ({ id: it.id, type: it.type, key: it.key, n: it.n, x: it.x, z: it.z, from: it.from });
function itemsList() { return Array.from(worldItems.values()).map(itemView); }
function dropOldestItem() {
  const oldest = worldItems.keys().next().value; // Map giữ thứ tự thêm vào
  if (oldest !== undefined) { worldItems.delete(oldest); io.emit("world_item_take", { id: oldest }); }
}
const nearItem = (p, it) => p && Math.hypot(p.x - it.x, p.z - it.z) <= ITEM_REACH;

function removePlayer(id) {
  dropWaiting(id);
  if (!players.delete(id)) return;
  for (const rp of players.values()) {            // chỉ báo cho những ai đang nhìn thấy người này
    if (rp.seen.delete(id)) rp.sock.emit("player_left", id);
  }
}

io.on("connection", (socket) => {
  // Giới hạn số kết nối cùng lúc từ một IP (chống mở hàng loạt tab / bot làm đầy phòng)
  const ip = clientIp(socket);
  const nConn = ipCount.get(ip) || 0;
  if (nConn >= MAX_CONN_PER_IP) { socket.disconnect(true); return; }
  ipCount.set(ip, nConn + 1);
  let ipReleased = false;
  const releaseIp = () => {
    if (ipReleased) return;
    ipReleased = true;
    const n = (ipCount.get(ip) || 1) - 1;
    if (n <= 0) ipCount.delete(ip); else ipCount.set(ip, n);
  };

  // Giới hạn tốc độ gói tin mỗi kết nối: ~50 gói/giây, cho dồn tối đa 100 gói. Chơi bình thường chỉ ~20 gói/giây
  // nên không bao giờ chạm trần; kẻ spam thì bị bỏ bớt gói, spam kéo dài thì bị ngắt.
  let tokens = 100, lastTok = Date.now(), strikes = 0, strikeT = lastTok;
  socket.use((packet, next) => {
    const t = Date.now();
    tokens = Math.min(100, tokens + (t - lastTok) * 0.05);
    lastTok = t;
    if (tokens < 1) {
      if (t - strikeT > 10000) { strikeT = t; strikes = 0; }
      if (++strikes > 600) socket.disconnect(true);
      return; // bỏ gói này
    }
    tokens -= 1;
    next();
  });

  // Người mới nhận ngay danh sách đang online. Chưa tạo nhân vật cho tới khi họ thật sự vào thế giới
  // (trước đây vừa kết nối là hiện "bóng ma" ở điểm xuất phát dù đang ở màn hình tạo nhân vật).
  socket.emit("world_items", itemsList());

  socket.on("player_update", (data) => {
    try {
      if (!data || typeof data !== "object") return;
      const now = Date.now();
      let p = players.get(socket.id);
      let isNew = false, wasWaiting = false;
      if (!p) {
        const adm = tryAdmit(socket, now);            // còn chỗ thì vào ngay, hết chỗ thì xếp hàng chờ
        if (!adm.ok) return;
        wasWaiting = adm.wasWaiting;
        p = newPlayer();
        p.sock = socket;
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
      if (typeof data.posture === "string" && /^[a-z]{1,16}$/.test(data.posture)) p.posture = data.posture;
      if (typeof data.room === "string") p.room = /^[A-Za-z0-9_:.\-]{1,24}$/.test(data.room) ? data.room : "out";
      else p.room = data.inBitexco ? "btx" : data.inCathedral ? "cath" : "out";
      if (typeof data.bubbleText === "string") p.bubble = stripBad(data.bubbleText).slice(0, 100);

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
        const iid = data.clientInstanceId.replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 64);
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

      // chỉ đánh dấu "có thay đổi" khi dữ liệu thật sự đổi: người đứng yên không tốn băng thông
      const key = [r2(p.x), r2(p.y), r2(p.z), r2(p.rotY), p.speed, p.riding ? 1 : 0, p.posture, p.room, p.bubble, p.petId, p.held, p.fs, p.wy].join("|");
      if (isNew || key !== p.key) { p.key = key; p.dirty = true; }
      if (cfgChanged && !isNew) { // đổi ngoại hình: gửi bản đầy đủ cho những ai đang thấy người này
        for (const [rid, rp] of players) if (rid !== socket.id && rp.seen.has(socket.id)) rp.sock.emit("player_joined", fullView(socket.id, p));
      }
      if (isNew) { // vừa vào thế giới: gửi những người xung quanh + vật phẩm trên đất
        socket.emit("state", snapshotFor(p));
        socket.emit("world_items", itemsList());
        if (wasWaiting) socket.emit("server_admitted", { online: players.size, max: MAX_PLAYERS });
      }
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
      const text = stripBad(payload.text).trim().slice(0, 100);
      if (!text) return;
      const sentName = typeof payload.sender === "string" ? stripBad(payload.sender).trim().slice(0, 24) : "";
      const sender = (p.cfg && p.cfg.name) || sentName || "Player"; // ưu tiên tên máy chủ đã ghi nhận: không ai mạo danh người khác được
      socket.broadcast.emit("chat_message", { senderId: socket.id, clientInstanceId: p.instanceId, sender, text });
    } catch (err) {
      console.error("chat_message lỗi:", err && err.message);
    }
  });

  // Bỏ vật phẩm ra đất: lưu lại và báo cho mọi người khác
  socket.on("world_item_drop", (payload, ack) => {
    const reply = (ok) => { if (typeof ack === "function") { try { ack({ ok }); } catch (_) {} } };
    try {
      const p = players.get(socket.id);
      if (!p || p.room !== "out") return reply(false);  // chỉ bỏ đồ ngoài trời, khi đã vào thế giới
      const now = Date.now();
      if (now - (p.lastDrop || 0) < 250) return reply(false);   // chống spam
      p.lastDrop = now;
      const it = cleanItem(payload);
      if (!it || worldItems.has(it.id) || !nearItem(p, it)) return reply(false);
      let mine = 0;
      for (const v of worldItems.values()) if (v.owner === socket.id) mine++;
      if (mine >= WORLD_ITEM_PER_PLAYER) return reply(false);   // một người không thể làm đầy cả bản đồ bằng đồ rác
      while (worldItems.size >= WORLD_ITEM_MAX) dropOldestItem();
      worldItems.set(it.id, Object.assign({ t: now, owner: socket.id }, it));
      socket.broadcast.emit("world_item_drop", itemView(it));
      reply(true);                                      // báo cho chính người bỏ: máy chủ đã nhận, từ giờ ai nhặt trước máy chủ phân xử
    } catch (err) {
      console.error("world_item_drop lỗi:", err && err.message);
      reply(false);
    }
  });

  // Nhặt vật phẩm: máy chủ quyết định ai nhặt trước (ack.ok = true cho đúng một người)
  socket.on("world_item_take", (payload, ack) => {
    const reply = (ok, reason) => { if (typeof ack === "function") { try { ack(ok ? { ok } : { ok, reason }); } catch (_) {} } };
    try {
      const p = players.get(socket.id);
      if (!p || !payload || typeof payload.id !== "string") return reply(false, "nop");   // máy chủ chưa nhận ra người chơi (vừa kết nối lại): client giữ món, thử lại
      const it = worldItems.get(payload.id);
      if (!it) return reply(false, "gone");             // đã có người nhặt / hết hạn
      if (!nearItem(p, it)) return reply(false, "far"); // vị trí máy chủ biết còn xa: KHÔNG xoá món, chỉ báo đứng lại gần
      worldItems.delete(payload.id);
      socket.broadcast.emit("world_item_take", { id: payload.id });
      reply(true);
    } catch (err) {
      console.error("world_item_take lỗi:", err && err.message);
      reply(false);
    }
  });

  // Người chơi quay về màn hình tạo nhân vật (vẫn đang kết nối) => gỡ khỏi bản đồ
  socket.on("player_leave", () => removePlayer(socket.id));

  // Chỉ xoá đúng socket vừa rớt (bản cũ lỗi: xoá nhầm cả bản mới khi kết nối lại => mất người vĩnh viễn)
  socket.on("disconnect", () => { releaseIp(); removePlayer(socket.id); });
});

// Gửi vị trí gộp: mỗi người chỉ nhận vị trí của những ai ở gần (cùng phòng, trong tầm nhìn) và chỉ khi có thay đổi.
// Người mới bước vào tầm nhìn nhận "player_joined", người rời khỏi tầm nhìn nhận "player_left".
function tick() {
  try {
    for (const rp of players.values()) {
      const moves = [];
      for (const [id, p] of players) {
        if (p === rp) continue;
        const was = rp.seen.has(id);
        const vis = inView(rp, p, was);
        if (vis && !was) { rp.seen.add(id); rp.sock.emit("player_joined", fullView(id, p)); }
        else if (!vis && was) { rp.seen.delete(id); rp.sock.emit("player_left", id); }
        else if (vis && p.dirty) moves.push(moveTuple(id, p));
      }
      if (moves.length) rp.sock.volatile.emit("moves", moves);
    }
    for (const p of players.values()) p.dirty = false;
  } catch (err) { console.error("tick lỗi:", err && err.message); }
  setTimeout(tick, tickDelay());
}
setTimeout(tick, tickDelay());

// Nhịp tim: danh sách đầy đủ những người đang thấy => tự sửa lỗi lệch nếu lỡ mất gói; thưa dần khi đông người
function snapshotLoop() {
  try { for (const rp of players.values()) rp.sock.emit("state", snapshotFor(rp)); }
  catch (err) { console.error("snapshot lỗi:", err && err.message); }
  setTimeout(snapshotLoop, snapshotDelay());
}
setTimeout(snapshotLoop, snapshotDelay());

// Người đang chờ mà ngừng gửi tín hiệu (đóng tab, mất mạng) thì bỏ khỏi hàng chờ
setInterval(() => {
  const now = Date.now();
  for (const id of waiting.slice()) { const m = waitMeta.get(id); if (!m || now - m.t > 8000) dropWaiting(id); }
}, 2000);

// Vật phẩm nằm trên đất quá 15 phút thì biến mất
setInterval(() => {
  const now = Date.now();
  for (const [id, it] of worldItems) {
    if (now - it.t > WORLD_ITEM_TTL_MS) { worldItems.delete(id); io.emit("world_item_take", { id }); }
  }
}, 30000);

process.on("uncaughtException", (err) => console.error("uncaughtException:", err));
process.on("unhandledRejection", (err) => console.error("unhandledRejection:", err));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Sai Gon Chill server đang chạy tại cổng ${PORT}`);
});
