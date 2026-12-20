// Nearby Radar – prototype server. No dependencies. Run: node server.js
// Users live in memory only (restart = everyone gone).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const STALE_MS = 60_000; // real users disappear if they stop reporting
const users = new Map(); // id -> {id,name,gender,lat,lon,seen,sim}

const mPerLat = 110540;
const mPerLon = lat => 111320 * Math.cos(lat * Math.PI / 180);

function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise(resolve => {
    let s = "";
    req.on("data", c => { s += c; if (s.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
  });
}
const num = v => (typeof v === "number" && isFinite(v) ? v : null);

const routes = {
  "POST /api/join": async (req, res) => {
    const b = await readBody(req);
    const name = String(b.name || "").trim().slice(0, 24);
    if (!name || !["male", "female"].includes(b.gender)) return send(res, 400, { error: "name and gender required" });
    const id = crypto.randomUUID();
    users.set(id, { id, name, gender: b.gender, lat: null, lon: null, seen: Date.now(), sim: false });
    send(res, 200, { id });
  },
  "POST /api/loc": async (req, res) => {
    const b = await readBody(req);
    const u = users.get(b.id);
    const lat = num(b.lat), lon = num(b.lon);
    if (!u || lat === null || lon === null) return send(res, 400, { error: "bad request" });
    Object.assign(u, { lat, lon, seen: Date.now() });
    send(res, 200, { ok: true });
  },
  "POST /api/leave": async (req, res) => {
    const b = await readBody(req);
    for (const [id, u] of users) if (id === b.id || (u.sim && u.owner === b.id)) users.delete(id);
    send(res, 200, { ok: true });
  },
  // Test helper: scatter fake users around the caller.
  "POST /api/sim": async (req, res) => {
    const b = await readBody(req);
    const me = users.get(b.id);
    if (!me || me.lat === null) return send(res, 400, { error: "send your location first" });
    const count = Math.min(Math.max(parseInt(b.count) || 10, 1), 200);
    const names = ["Aria","Ben","Chloe","Dev","Esha","Finn","Gita","Hari","Isha","Jay","Kira","Leo","Maya","Nikhil","Orla","Pia","Quin","Ravi","Sana","Tom"];
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * 2 * Math.PI, d = Math.sqrt(Math.random()) * 1500;
      const id = crypto.randomUUID();
      users.set(id, {
        id, sim: true, owner: me.id, seen: Date.now(),
        name: names[Math.floor(Math.random() * names.length)] + " (sim)",
        gender: Math.random() < 0.5 ? "male" : "female",
        lat: me.lat + (Math.cos(ang) * d) / mPerLat,
        lon: me.lon + (Math.sin(ang) * d) / mPerLon(me.lat),
      });
    }
    send(res, 200, { ok: true });
  },
  // Server computes relative offsets so clients never receive other users' raw coordinates.
  "GET /api/nearby": (req, res, url) => {
    const me = users.get(url.searchParams.get("id"));
    const radius = Math.min(Math.max(Number(url.searchParams.get("radius")) || 500, 50), 20000);
    if (!me) return send(res, 404, { error: "unknown user" });
    me.seen = Date.now();
    const others = [];
    if (me.lat !== null) {
      for (const u of users.values()) {
        if (u.id === me.id || u.lat === null) continue;
        const x = (u.lon - me.lon) * mPerLon(me.lat), y = (u.lat - me.lat) * mPerLat;
        const d = Math.hypot(x, y);
        if (d <= radius) others.push({ id: u.id, name: u.name, gender: u.gender, x: Math.round(x), y: Math.round(y), d: Math.round(d) });
      }
    }
    send(res, 200, { total: users.size, others });
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) return handler(req, res, url);
  // static files
  const file = path.join(__dirname, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname).replace(/^(\.\.[\\/])+/, ""));
  if (!file.startsWith(path.join(__dirname, "public"))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": file.endsWith(".html") ? "text/html" : "text/plain" });
    res.end(data);
  });
});

// housekeeping + random walk for simulated users
setInterval(() => {
  const now = Date.now();
  for (const [id, u] of users) {
    if (u.sim) {
      const step = 8, a = Math.random() * 2 * Math.PI;
      u.lat += (Math.cos(a) * step) / mPerLat;
      u.lon += (Math.sin(a) * step) / mPerLon(u.lat);
      if (!users.has(u.owner)) users.delete(id);
    } else if (now - u.seen > STALE_MS) users.delete(id);
  }
}, 2000);

server.listen(PORT, () => console.log(`Nearby Radar running at http://localhost:${PORT}`));
