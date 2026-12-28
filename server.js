// Nearby Radar – prototype server. No dependencies. Run: node server.js
// Users live in memory only (restart = everyone gone).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const STALE_MS = 60_000; // hidden from radars after this long without contact, but stays signed in
const users = new Map(); // public id -> {id,token,name,gender,lat,lon,seen,sim,inbox}
let seq = 0; // message counter

// Others can see your id, so requests are authenticated with a private token instead.
function auth(req) {
  const t = req.headers["x-token"];
  if (t) for (const u of users.values()) if (u.token === t) return u;
  return null;
}
function deliver(from, to, text) {
  to.inbox.push({ seq: ++seq, from: from.id, name: from.name, gender: from.gender, text });
  if (to.inbox.length > 100) to.inbox.shift();
}

const mPerLat = 110540;
const mPerLon = lat => 111320 * Math.cos(lat * Math.PI / 180);

// Great-circle distance and compass bearing, so positions stay right over thousands of km.
function offset(from, to) {
  const rad = Math.PI / 180, R = 6371000;
  const p1 = from.lat * rad, p2 = to.lat * rad, dl = (to.lon - from.lon) * rad;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const d = 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  const b = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl));
  return { x: d * Math.sin(b), y: d * Math.cos(b), d };
}

// Privacy: exact positions are never stored. Each one is rounded to the centre of a
// square about 1 km wide, and nothing is ever reported as closer than 1 km.
const CELL_M = 1000;
function coarse(prev, lat, lon) {
  // stay in the old square until clearly outside it, so pins don't flip at an edge
  if (prev.lat !== null && Math.abs(lat - prev.lat) * mPerLat < CELL_M * 0.65
    && Math.abs(lon - prev.lon) * mPerLon(prev.lat) < CELL_M * 0.65) return { lat: prev.lat, lon: prev.lon };
  const dLat = CELL_M / mPerLat;
  const cLat = (Math.floor(lat / dLat) + 0.5) * dLat;
  const dLon = CELL_M / Math.max(mPerLon(cLat), 1000);
  return { lat: cLat, lon: (Math.floor(lon / dLon) + 0.5) * dLon };
}
function floor(o) {
  if (o.d >= CELL_M) return o;
  const k = o.d ? CELL_M / o.d : 0;
  return { x: o.x * k, y: o.d ? o.y * k : CELL_M, d: CELL_M };
}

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
    const token = crypto.randomUUID();
    users.set(id, { id, token, name, gender: b.gender, lat: null, lon: null, seen: Date.now(), sim: false, inbox: [] });
    send(res, 200, { id, token });
  },
  "POST /api/loc": async (req, res) => {
    const b = await readBody(req);
    const u = auth(req);
    const lat = num(b.lat), lon = num(b.lon);
    if (!u || lat === null || lon === null) return send(res, 400, { error: "bad request" });
    Object.assign(u, coarse(u, lat, lon), { seen: Date.now() });
    send(res, 200, { ok: true });
  },
  // App minimised or screen off: forget the location, keep the user signed in.
  "POST /api/hide": (req, res) => {
    const u = auth(req);
    if (u) u.lat = u.lon = null;
    send(res, 200, { ok: true });
  },
  "POST /api/leave": async (req, res) => {
    const me = auth(req);
    if (me) for (const [id, u] of users) if (id === me.id || (u.sim && u.owner === me.id)) users.delete(id);
    send(res, 200, { ok: true });
  },
  // Test helper: scatter fake users around the caller.
  "POST /api/sim": async (req, res) => {
    const b = await readBody(req);
    const me = auth(req);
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
  "POST /api/msg": async (req, res) => {
    const b = await readBody(req);
    const me = auth(req);
    if (!me) return send(res, 401, { error: "please join again" });
    const to = users.get(b.to);
    const text = String(b.text || "").trim().slice(0, 500);
    if (!to || to === me) return send(res, 404, { error: "that user has left" });
    if (!text) return send(res, 400, { error: "empty message" });
    if (Date.now() - (me.lastMsg || 0) < 500) return send(res, 429, { error: "slow down a little" });
    me.lastMsg = Date.now();
    if (to.sim) setTimeout(() => deliver(to, me, "Auto-reply: got \"" + text.slice(0, 100) + "\""), 1000);
    else deliver(me, to, text);
    send(res, 200, { ok: true });
  },
  // Server computes relative offsets so clients never receive other users' raw coordinates.
  "GET /api/nearby": (req, res, url) => {
    const me = auth(req);
    const radius = Math.min(Math.max(Number(url.searchParams.get("radius")) || 500, 50), 20100000); // up to halfway round the Earth
    if (!me) return send(res, 404, { error: "unknown user" });
    me.seen = Date.now();
    const others = [];
    if (me.lat !== null) {
      for (const u of users.values()) {
        if (u.id === me.id || u.lat === null) continue;
        const owner = u.sim ? users.get(u.owner) : u;
        // test users sit around their owner, so they are hidden along with them
        if (!owner || owner.lat === null || Date.now() - owner.seen > STALE_MS) continue;
        const { x, y, d } = floor(offset(me, u));
        if (d <= radius) others.push({ id: u.id, name: u.name, gender: u.gender, x: Math.round(x), y: Math.round(y), d: Math.round(d) });
      }
    }
    const after = Number(url.searchParams.get("after")) || 0;
    send(res, 200, { total: users.size, others, messages: me.inbox.filter(m => m.seq > after) });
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

// random walk for simulated users (real users are only removed when they tap Leave)
setInterval(() => {
  for (const [id, u] of users) {
    if (!u.sim) continue;
    const step = 8, a = Math.random() * 2 * Math.PI;
    u.lat += (Math.cos(a) * step) / mPerLat;
    u.lon += (Math.sin(a) * step) / mPerLon(u.lat);
    if (!users.has(u.owner)) users.delete(id);
  }
}, 2000);

server.listen(PORT, () => console.log(`Nearby Radar running at http://localhost:${PORT}`));
