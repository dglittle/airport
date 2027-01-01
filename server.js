#!/usr/bin/env node
// airport tower — the control tower. Runs on the always-on machine (e.g. a small cloud VM)
// so the airfield is always serving; can also run on localhost for yard use.
//
// The tower's shelf doc OWNS every session: params (title/emoji/host/cwd/model/
// systemPrompt/systemMode/tools) + the full message mirror
// messages{m000001…: {role:user|ai|tool, text, ts, synced, stats}}. Everything
// is data manipulation (patches) until someone runs a turn — then the tower
// hands a SELF-CONTAINED run command to the session's host daemon (ground crew).
//
//   HTTP  GET  /            airport.html (page-version stamped for self-reload)
//         GET  /pagever     {v}
//         GET  /p/<serveKey>/<plane>/<path>   a plane's file over plain HTTP (see "plane files over plain HTTP")
//         GET  /sw.js       the page's service worker (offline reloads open the last copy)
//         GET  /health      {ok, ...}
//         GET  /doc?pass=   the shelf doc (register-script verification / debug)
//         POST /auth        {pass} → {ok}
//         POST /update      {pass?, patch} → shelf-merge + broadcast (register scripts)
//         POST /run         {pass?, id, text?} → run a turn (curl-able)
//         POST /wake        {pass?, id} → fire one ⏰ timer wake now (see wakeTick)
//         POST /queue       {pass?, id, text} → ⏭ queue a message if flying, else fly it now
//         POST /ember       {pass?, id, action} → stop|pause|resume a 🔥 ember tile (see ember tiles)
//         GET  /dictate/vocab · POST /dictate/chunk · POST /dictate/merge   🎙 the dictation view (see "dictation")
//         POST /whisper?pass= raw audio → OpenAI transcription (gpt-4o-mini-transcribe + the tarmac's vocabulary)
//   WS    browsers + host daemons connect, auth, receive the doc, exchange
//         deltas; run/interrupt/fs are routed to the owning host's socket.
//
// Auth: one passphrase (AIRPORT_PASS env, or AIRPORT_PASS= line in
// ~/.airport/.env). Unset = open (localhost/yard use). Browsers keep it in
// localStorage; daemons read the same env. TLS via AIRPORT_TLS_CERT/_KEY.
//
// Lineage: two earlier projects — marina (the multi-machine hub) + corral
// (the single-machine original). Shelf merge: github.com/dglittle/shelf.

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const https = require("https");

const STATE_DIR = process.env.AIRPORT_STATE_DIR || path.join(os.homedir(), ".airport");
try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch (_) {}

// ---------- env (~/.airport/.env supplies defaults; real env wins) ----------
try {
  const envText = fs.readFileSync(path.join(STATE_DIR, ".env"), "utf8");
  for (const m of envText.matchAll(/^([A-Z0-9_]+)\s*=\s*(\S+)/gm))
    if (process.env[m[1]] == null) process.env[m[1]] = m[2];
} catch (_) {}

const PORT = Number(process.env.AIRPORT_PORT || 7800);
const VERSION = "1.0";
const PASS = process.env.AIRPORT_PASS || null; // null = open (yard mode)
const DIR = __dirname;
const HTML = path.join(DIR, "airport.html");
const DATA = process.env.AIRPORT_DATA || path.join(DIR, "airport-data.json");
const HOT_MS = 3600_000; // CLI prompt-cache TTL on subscription (ephemeral_1h, verified)

process.on("unhandledRejection", (x) => log(`unhandledRejection: ${(x && x.stack) || x}`));
process.on("uncaughtException", (x) => log(`uncaughtException: ${(x && x.stack) || x}`));

function log(msg) {
  console.log(`[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${msg}`);
}

// ---------- shelf (verbatim — github.com/dglittle/shelf) ----------
function shelf_merge(shelf, incoming) {
    if (!(incoming instanceof Array)) incoming = [incoming, null]
    let [val, ver, change] = merge(shelf[0], shelf[1], incoming[0], incoming[1])
    shelf[0] = val
    shelf[1] = ver
    return change

    function is_obj(o) { return o && typeof o == 'object' && !Array.isArray(o) }
    function ver_num(x) { return (x instanceof Array) ? x[0] : x }

    function make_ver(val) {
        let x = {}
        for (let [k, v] of Object.entries(val))
            x[k] = is_obj(v) ? [1, make_ver(v)] : 1
        return x
    }

    function merge(a_val, a_ver, b_val, b_ver) {
        if (b_ver == null) {
            if (!is_obj(a_val) || !is_obj(b_val)) {
                if (a_val == b_val) return [a_val, a_ver, null]
                b_ver = (a_ver ? ver_num(a_ver) : 0) + 1
                if (is_obj(b_val)) b_ver = [b_ver, make_ver(b_val)]
                return [b_val, b_ver, [b_val, b_ver]]
            }
        } else {
            let c = (a_ver != null) ? (ver_num(a_ver) - ver_num(b_ver)) : -1
            if (c > 0) return [a_val, a_ver, null]
            if (c < 0) return [b_val, b_ver, [b_val, b_ver]]
        }

        if (is_obj(a_val) && is_obj(b_val)) {
            let change = null
            for (let key of Object.keys(a_ver[1])) {
                if ((!b_ver && b_val[key] !== undefined) || b_ver?.[1][key] != null) {
                    let [val, ver, c] = merge(a_val[key], a_ver[1][key], b_val[key], b_ver?.[1][key])

                    if (val != null) a_val[key] = val
                    else delete a_val[key]

                    a_ver[1][key] = ver
                    if (c) {
                        if (!change) change = [{}, [ver_num(a_ver), {}]]
                        change[0][key] = c[0]
                        change[1][1][key] = c[1]
                    }
                }
            }
            for (let key of Object.keys(b_val)) {
                if (a_ver[1][key] == null) {
                    let [val, ver, c] = merge(null, null, b_val[key], b_ver?.[1][key])

                    if (val != null) a_val[key] = val
                    else delete a_val[key]

                    if (ver != null) a_ver[1][key] = ver

                    if (c) {
                        if (!change) change = [{}, [ver_num(a_ver), {}]]
                        change[0][key] = c[0]
                        change[1][1][key] = c[1]
                    }
                }
            }
            return [a_val, a_ver, change]
        } else if (JSON.stringify(a_val) >= JSON.stringify(b_val)) {
            return [a_val, a_ver, null]
        } else {
            return [b_val, b_ver, [b_val, b_ver]]
        }
    }
}

// ---------- doc + persistence ----------
let doc = [null, null];
let inside = false;   // the doc is a landed plane's own for a moment (inHangar): nothing to save or send
try {
  const saved = JSON.parse(fs.readFileSync(DATA, "utf8"));
  doc = saved.length === 2 ? saved : [saved, null];
} catch (_) {}
shelf_merge(doc, { sessions: {}, hosts: {} }); // ensure shape
// ---- limbo: a ground crew we can't hear from may still be flying its turns ----
// (tower restart, network blip, a laptop asleep for hours). Its running planes go "offline but still
// running" — for as long as it takes: turns run detached on their machine (a sleeping laptop's just
// pause), so when the crew is back it reports which turns are still flying (kept flying) and which
// finished meanwhile (their run-done arrives from its outbox). After LIMBO_MS of silence a plane gets
// one ⏸ note; messages sent meanwhile ⏭ queue as for any flying plane. ◼ while the crew is away lands
// the plane here (see the browser "interrupt") and the turn is stopped when the crew is back.
const LIMBO_MS = 90_000;
const limboTimers = {};
function armLimbo(host) {
  clearTimeout(limboTimers[host]);
  limboTimers[host] = setTimeout(() => {
    delete limboTimers[host];
    if (hostSocket(host)) return;
    for (const [id, s] of Object.entries(doc[0].sessions || {}))
      if (s && s.host === host && s.running)
        addBox(id, "tool", `⏸ the ground crew on ${host} is unreachable (asleep or offline?) — this turn may still be flying there: what it does lands here when the crew is back. Messages meanwhile ⏭ queue; ◼ gives up on the turn.`, { synced: true, sys: true });
  }, LIMBO_MS);
}
// boot cleanup: daemons re-report. Running planes go into limbo (their crews will say
// whether they're still flying); hosts are offline until they dial in.
const bootLimbo = new Set();
for (const [id, s] of Object.entries(doc[0].sessions || {})) {
  if (s && s.ctxTrimming) shelf_merge(doc, { sessions: { [id]: { ctxTrimming: null } } }); // a ✂ trim cut off by the restart (its result still lands)
  if (s && (s.running || s.state === "processing")) {
    shelf_merge(doc, { sessions: { [id]: { state: "offline" } } });
    if (s.running) bootLimbo.add(s.host); else shelf_merge(doc, { sessions: { [id]: { running: false } } });
  }
}
setTimeout(() => { for (const h of bootLimbo) armLimbo(h); }, 0);
for (const [h, v] of Object.entries(doc[0].hosts || {}))
  if (v && v.online) shelf_merge(doc, { hosts: { [h]: { online: false } } });

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA, JSON.stringify(doc), (e) => { if (e) log("save failed: " + e.message); });
  }, 400);
}

// ---------- clients + fanout ----------
const clients = new Set(); // authed ws; ws._role = "browser"|"host", ws._host = name
function apply(patch) {
  const was = {};   // each touched plane's version before the merge: a lite delta must tell a new plane from an edit
  if (isObj(patch) && isObj(patch.sessions)) for (const id of Object.keys(patch.sessions)) { const v = sessVer(id); was[id] = Array.isArray(v) ? v[0] : v; }
  const delta = shelf_merge(doc, [patch, null]);
  if (delta && !inside) { fanDelta(delta, was); save(); }
  return delta;
}

// ---------- 🪶 lite browsers: messages only for the planes they open ----------
// A page that auths with {lite: true, open: [ids]} gets the doc without other planes' messages (the
// bulk of it); {type:"open", ids} → {type:"opened", id, delta} then adds a plane's whole messages
// subtree as a versioned shelf patch (the doc's own versions, so later deltas merge as before). An
// opened plane stays live for that socket. For planes it hasn't opened, a socket still gets the boxes
// the page reads on the tarmac: user boxes that are pending (⏭ queued counts) or under 15 min old (the
// outbox check). Those keys are tracked per socket (ws._known) and always sent whole with their
// versions, so an edit never lands on a box the page doesn't have. Pages that don't ask (old pages,
// icon watch) and ground crews get the full doc and every delta, as before.
const LITE_KEEP_MS = 15 * 60_000;
const isObj = (o) => o && typeof o === "object" && !Array.isArray(o);
const liteKeep = (b) => isObj(b) && b.role === "user" && (!b.synced || (b.ts || 0) > Date.now() - LITE_KEEP_MS);
const sessVer = (id) => { const v = doc[1] && doc[1][1].sessions; return Array.isArray(v) ? v[1][id] : null; };
const msgsVer = (id) => { const v = sessVer(id); return Array.isArray(v) && Array.isArray(v[1].messages) ? v[1].messages : null; };
// the boxes a lite socket keeps for a plane it hasn't opened: [val, ver] of its messages, or null
function liteBoxes(ws, id) {
  const s = sess(id), mv = msgsVer(id), known = new Set();
  ws._known.set(id, known);
  if (!s || !isObj(s.messages) || !mv) return null;
  const val = {}, ver = {};
  for (const [k, b] of Object.entries(s.messages)) if (liteKeep(b) && mv[1][k] != null) { val[k] = b; ver[k] = mv[1][k]; known.add(k); }
  return known.size ? [val, [mv[0], ver]] : null;
}
function liteDoc(ws) {
  const [val, ver] = doc;
  if (!isObj(val.sessions) || !Array.isArray(ver[1].sessions)) return doc;
  const sv = { ...val.sessions }, svr = { ...ver[1].sessions[1] };   // (key order kept: it's the tiles' stacking order)
  for (const [id, s] of Object.entries(val.sessions)) {
    const v = svr[id];
    if (ws._open.has(id) || !isObj(s) || !Array.isArray(v) || !("messages" in s)) continue;
    const { messages, ...rest } = s, { messages: _, ...restVer } = v[1];
    const kept = liteBoxes(ws, id);
    sv[id] = kept ? { ...rest, messages: kept[0] } : rest;
    svr[id] = [v[0], kept ? { ...restVer, messages: kept[1] } : restVer];
  }
  return [{ ...val, sessions: sv }, [ver[0], { ...ver[1], sessions: [ver[1].sessions[0], svr] }]];
}
// one delta as a lite socket should see it (null = nothing in it for that socket)
function liteDelta(ws, delta, was) {
  const [val, ver] = delta;
  if (!isObj(val) || !isObj(val.sessions) || !Array.isArray(ver) || !Array.isArray(ver[1].sessions)) return delta;
  let sv = null, svr = null;
  for (const id of Object.keys(val.sessions)) {
    const s = val.sessions[id], v = ver[1].sessions[1][id];
    if (s == null) { ws._open.delete(id); ws._known.delete(id); continue; }   // deleted: a new plane under the same id starts unopened
    if (ws._open.has(id) || !isObj(s) || !isObj(s.messages) || !Array.isArray(v) || !Array.isArray(v[1].messages)) continue;
    const cur = (sess(id) || {}).messages || {}, mv = msgsVer(id), dv = v[1].messages;
    let known = ws._known.get(id);
    if (!known) ws._known.set(id, (known = new Set()));
    const mval = {}, mver = {};
    for (const k of Object.keys(dv[1])) {
      const b = cur[k];
      if (b == null) { if (known.delete(k)) { mval[k] = null; mver[k] = dv[1][k]; } continue; }   // a deleted box
      if (!(known.has(k) || liteKeep(b)) || !mv || mv[1][k] == null) continue;
      known.add(k); mval[k] = b; mver[k] = mv[1][k];   // the whole box at its current version (the doc already holds this delta)
    }
    const { messages, ...rest } = s, { messages: _, ...restVer } = v[1];
    const keep = Object.keys(mver).length;
    if (!sv) { sv = { ...val.sessions }; svr = { ...ver[1].sessions[1] }; }
    if (!keep && !Object.keys(rest).length && was[id] === v[0]) { delete sv[id]; delete svr[id]; continue; }   // only boxes it doesn't hold changed
    sv[id] = keep ? { ...rest, messages: mval } : rest;
    svr[id] = [v[0], keep ? { ...restVer, messages: [dv[0], mver] } : restVer];
  }
  if (!sv) return delta;
  if (!Object.keys(sv).length && Object.keys(val).length === 1) return null;
  return [{ ...val, sessions: sv }, [ver[0], { ...ver[1], sessions: [ver[1].sessions[0], svr] }]];
}
function fanDelta(delta, was) {
  let full = null;
  const fullMsg = () => full || (full = JSON.stringify({ type: "delta", delta }));
  for (const ws of clients) {
    if (ws.readyState !== 1) continue;
    let s = null;
    if (!ws._lite) s = fullMsg();
    else { const d = liteDelta(ws, delta, was || {}); if (!d) continue; s = d === delta ? fullMsg() : JSON.stringify({ type: "delta", delta: d }); }
    try { ws.send(s); } catch (_) {}
  }
}
// a lite socket opens planes: each one's whole messages subtree, versioned along the doc's own path
function liteOpen(ws, ids) {
  for (const id of ids) {
    if (typeof id !== "string" || !sess(id)) continue;
    if (ws._open.has(id)) { try { ws.send(JSON.stringify({ type: "opened", id, delta: null })); } catch (_) {} continue; }
    ws._open.add(id); ws._known.delete(id);
    const s = sess(id), sv = sessVer(id), mv = msgsVer(id);
    const delta = mv && Array.isArray(sv) && isObj(s.messages) ? [{ sessions: { [id]: { messages: s.messages } } },
      [doc[1][0], { sessions: [doc[1][1].sessions[0], { [id]: [sv[0], { messages: mv }] }] }]] : null;
    try { ws.send(JSON.stringify({ type: "opened", id, delta })); } catch (_) {}
  }
}

// ---------- helpers ----------
const sess = (id) => (doc[0].sessions || {})[id];
const orderedBoxes = (s) => Object.keys(s.messages || {}).sort().map((k) => ({ key: k, ...s.messages[k] }));
function nextKey(s) {
  const keys = Object.keys(s.messages || {}).sort();
  const last = keys.length ? parseInt(keys[keys.length - 1].slice(1), 10) : 0;
  return "m" + String(last + 1).padStart(6, "0");
}
function addBox(id, role, text, extra, more) {
  const s = sess(id);
  if (!s) return null;
  const key = nextKey(s);
  const box = Object.assign({ role, text, ts: Date.now() }, extra || {});
  const d = Number(s.indent) || 0;             // detour depth: every new box —
  if (d && box.depth == null) box.depth = d;   // user, ai, tool — rides at the session's current level
  apply({ sessions: { [id]: Object.assign({ messages: { [key]: box } }, more) } });
  if (role === "user") recentSoon();
  return key;
}
function hostSocket(hostName) {
  for (const c of clients) if (c._role === "host" && c._host === hostName && c.readyState === 1) return c;
  return null;
}
const fsWaiters = new Map(); // reqId -> browser socket (or a {readyState, send} stand-in: servePlaneFile)

// ---------- 📂 plane files over plain HTTP: GET /p/<serveKey>/<plane>/<path in its cwd> ----------
// So an .html a plane writes shows its images, CSS and links (relative URLs resolve under the same prefix), in the
// file viewer's iframe or full screen in its own tab. The file is read through that plane's ground crew (any
// machine), with the same cwd/whitelist checks as the file explorer. One secret key in the URL (<state>/serve.key,
// 600; delete it + restart the tower to revoke every link); doc.serveKey tells logged-in pages. Every response is
// CSP-sandboxed (an opaque origin, even top-level), so a served page can't read the airport's own storage or keys.
const SERVE_KEY = (() => { const f = path.join(STATE_DIR, "serve.key");
  try { const k = fs.readFileSync(f, "utf8").trim(); if (k.length >= 24) return k; } catch (_) {}
  const k = crypto.randomBytes(24).toString("base64url"); fs.writeFileSync(f, k + "\n", { mode: 0o600 }); return k; })();
setTimeout(() => { if ((doc[0] || {}).serveKey !== SERVE_KEY) apply({ serveKey: SERVE_KEY }); }, 0);
const SERVE_MIME = { html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", json: "application/json",
  md: "text/plain", txt: "text/plain", csv: "text/plain", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", ico: "image/x-icon", xml: "application/xml" };
function servePlaneFile(req, res, url) {
  const parts = url.pathname.split("/").slice(2);   // [key, plane, ...path]
  const fail = (code, msg) => { res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); res.end(msg); };
  if (parts.length < 3 || !sameSecret(parts[0] || "", SERVE_KEY)) return fail(404, "not found");
  let id, rel; try { id = decodeURIComponent(parts[1]); rel = parts.slice(2).map(decodeURIComponent).join("/"); } catch (_) { return fail(400, "bad path"); }
  if (!rel || rel.endsWith("/")) rel += "index.html";
  const s = sess(id) || hangared(id);   // a landed plane's links keep working
  if (!s || s.kind) return fail(404, "no such plane");
  const host = hostSocket(s.host);
  if (!host) return fail(503, "the ground crew on " + s.host + " is offline");
  const reqId = "p" + crypto.randomBytes(8).toString("hex");
  let done = false;
  const finish = (m) => {
    if (done) return; done = true; fsWaiters.delete(reqId);
    if (!m || !m.ok) return fail(404, (m && m.error) || "timed out");
    const ext = (rel.split(".").pop() || "").toLowerCase(), type = SERVE_MIME[ext] || (m.mime || "application/octet-stream");
    let body;
    if (m.b64) body = Buffer.from(m.b64, "base64");
    else if (m.text != null) body = Buffer.from(m.text + (m.truncated ? "\n<!-- airport: truncated (text files are served up to 5 MB) -->" : ""), "utf8");
    else return fail(413, "too big for airport to serve (files up to 20 MB) · " + (m.size || 0) + " bytes");
    res.writeHead(200, { "Content-Type": type + (/^text\/|json|xml|javascript/.test(type) ? "; charset=utf-8" : ""), "Content-Length": body.length,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "sandbox allow-scripts allow-popups allow-forms allow-modals" });
    res.end(body);
  };
  fsWaiters.set(reqId, { readyState: 1, send: (str) => { try { finish(JSON.parse(str)); } catch (_) { finish(null); } } });
  setTimeout(() => finish(null), 30000);
  try { host.send(JSON.stringify({ type: "fs", reqId, session: id, cwd: s.cwd || "", op: "read", rel, raw: true })); } catch (_) { finish(null); }
}
const trimWaiters = new Map(); // reqId -> {ws, session, op}

// ---------- ✂ auto-trim (the work is ctxtrim.js on the ground crew holding the transcript) ----------
// The page's tool boxes are a mirror, so a trimmed item's box is found by its text
// (the crew sends the exact box text it streamed); duplicates pair up newest-first.
function trimMarks(s, marks) {
  const pool = new Map();
  for (const b of orderedBoxes(s)) if (b.role === "tool" && !b.sys && !b.err) {
    const a = pool.get(b.text); if (a) a.push(b.key); else pool.set(b.text, [b.key]);
  }
  const out = {};
  for (let i = marks.length - 1; i >= 0; i--) {
    const a = pool.get(String(marks[i].text));
    if (a && a.length) out[a.pop()] = String(marks[i].mark || "✂");
  }
  return out;
}
const fmtTokK = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : Math.round((n || 0) / 1000) + "k");
function trimNote(m) {
  const c = m.counts || {}, plural = (n, one, many) => n + " " + (n === 1 ? one : many);
  const parts = [c.truncate && "trimmed " + plural(c.truncate, "big tool result", "big tool results"),
    c.remove && "removed " + plural(c.remove, "tool result", "tool results"),
    c.thinking && "dropped " + plural(c.thinking, "thinking block", "thinking blocks"),
    c.collapse && "collapsed " + plural(c.collapse, "tool-call input", "tool-call inputs")].filter(Boolean);
  const cost = m.price ? ` ≈ $${((m.after || 0) * m.price.w1 / 1e6).toFixed(2)}` : "";
  return `✂ auto-trim −${Math.round((m.frac || 0) * 100)}%: ${fmtTokK(m.before)} → ~${fmtTokK(m.after)} ctx. ${parts.join(", ")} (oldest material only; the last two turns and all your and Claude's text untouched).` +
    `\nThe next turn re-reads the whole context cold: one cache write${cost}. The original is kept: ↶ undo in the ✂ panel until the next turn.`;
}
const termOwners = new Map(); // termId -> {ws (browser), hostName}

// ---------- run routing (the ⚡): tower builds a self-contained command ----------
// ---------- 📋 the whiteboard: a pane beside the chat that stays put while the replies go by ----------
// s.board = its markdown. The plane writes it with `tarmac.js whiteboard` (boardBy "plane"); the user ticks, edits, wipes or
// pins a reply to it in the page (boardBy "user"). The plane knows what it wrote itself, so it's only told when the user
// changed the whiteboard since (boardAt > boardTold), or when its transcript lost the whiteboard (rebuilt, trimmed, moved).
// That note is a user box of its own, AFTER the message it rides with: a zap of that turn then finds its exact prompt.
function boardNote(s) {
  const edited = s.boardBy === "user" && (s.boardAt || 0) > (s.boardTold || 0);
  const moved = s.claudeSessionId && (s.sidHost !== s.host || (s.sidRunner === "codex") !== /^gpt-/.test(s.model || ""));
  if (!edited && !(s.board && (s.dirty || (s.trim && s.trim.text) || moved))) return null;
  const who = doc[0].owner || "the user";
  return (edited ? `📋 (from airport) ${who} ${s.board ? "changed" : "wiped"} the whiteboard since you last saw it.` : "📋 (from airport) A reminder of the whiteboard beside this chat.")
    + (s.board ? ` It now reads:\n\n<whiteboard>\n${s.board}\n</whiteboard>\n\n${who} has it in view, so there's no need to repeat it in your reply.` : " It's empty now.")
    + ` You can change it: \`node ~/airport/tarmac.js whiteboard\` prints how.`;
}
// Starts a plane's turn: true = it took off. "queued" = its airfield is full or away, so the message waits in
// the plane as ⏭ queued and flies by itself (parkRun, kickQueues). Anything else = refused: fail(why) was called.
function turnsOn(hostName) {   // per-airfield turn cap: UI override (hosts[h].turnCap) > daemon's env default
  const h = (doc[0].hosts || {})[hostName] || {};
  return { cap: Math.max(1, Number(h.turnCap) || Number(h.maxTurns) || 2),
    flying: Object.values(doc[0].sessions || {}).filter((x) => x && x.host === hostName && x.running).length };
}
function pendingTail(s) {   // what the next turn would say: the trailing run of unsynced user boxes
  const boxes = orderedBoxes(s);
  let i = boxes.length;
  while (i > 0 && boxes[i - 1].role === "user" && !boxes[i - 1].synced) i--;
  return boxes.slice(i);
}
function parkRun(id, why) {
  const s = sess(id), w = "⏭ waiting: " + why, messages = {};
  for (const b of pendingTail(s)) if (!b.queued) messages[b.key] = { queued: true };
  if (!/^⏭ waiting/.test(s.queueWait || "")) log(`${id} waits to fly: ${why}`);
  if (s.queueWait !== w || Object.keys(messages).length) apply({ sessions: { [id]: { queueWait: w, messages } } });
  return "queued";
}
function routeRun(id, text, onFail) {
  const s = sess(id);
  const fail = (e) => { if (!s || s.queueWait !== "⏭ waiting: " + e) log(`run refused (${id}): ${e}`); return onFail(e); };
  if (!s) return fail("no such session");
  if (s.kind) return fail(s.kind === "note" ? "that's a 📝 note — nothing to fly" : "that's a " + s.kind + " tile — nothing to fly");
  if (s.running) return fail("already running");
  if (s.ctxTrimming) return fail("✂ trimming the context — a moment");
  if (typeof text === "string" && text.trim()) addBox(id, "user", text.trim().slice(0, 64 * 1024));
  const boxes = orderedBoxes(sess(id)), promptBoxes = pendingTail(sess(id));
  if (!promptBoxes.length) return fail("nothing new to say — add a user box first");
  const host = hostSocket(s.host), hostInfo = (doc[0].hosts || {})[s.host] || {};
  if (!host) return (doc[0].hosts || {})[s.host] ? parkRun(id, s.host + " is offline") : fail("no ground crew online for '" + (s.host || "?") + "'");
  if (/^gpt-/.test(s.model || "") && !hostInfo.codex)
    return fail("the ground crew on " + s.host + " needs a restart to fly gpt models (codex)");
  const { cap, flying } = turnsOn(s.host);
  if (flying >= cap) return parkRun(id, `${s.host} is full (${flying} of ${cap} flying)`);
  const history = boxes.slice(0, boxes.length - promptBoxes.length)
    .filter((b) => b.role === "user" || b.role === "ai")
    .map((b) => ({ role: b.role, text: b.text || "" }));
  const note = boardNote(s);
  if (note) promptBoxes.push({ key: addBox(id, "user", note, { board: true }, { boardTold: Date.now() }), text: note });
  const prompt = promptBoxes.map((b) => b.text).join("\n\n");
  // lastToken = the account this turn flies on: the plane's pin, else the airfield's
  // sticky index (best guess at launch; run-done reports the real one, e.g. after failover)
  const nTok = Number(hostInfo.tokens) || 0, pin = Number(s.token) || 0;
  const lastToken = nTok && !/^gpt-/.test(s.model || "") ? (pin >= 1 && pin <= nTok ? pin : Number(hostInfo.activeToken) || 1) : null;
  // runBoxKeys: exactly the boxes this turn carries — run-done marks only THESE synced
  // (a box queued/stowed mid-flight was never seen by the run and must survive)
  // runId: this run's id — the crew echoes it (and the box keys) in run-done / run-busy, so a run-done
  // lands only its own run's boxes, even after the tower lost track of a turn (see run-done)
  const rid = crypto.randomBytes(6).toString("hex");
  const off = Object.fromEntries(promptBoxes.filter((b) => b.queued).map((b) => [b.key, { queued: null }]));   // not waiting any more
  apply({ sessions: { [id]: { messages: off, running: true, state: "processing", startedAt: Date.now(), lastError: null, lastToken,
    ...(s.board || s.boardWas ? { boardWas: s.board || null } : {}),   // the page marks what this turn changes on it
    runBoxKeys: promptBoxes.map((b) => b.key), runId: rid, stopOnReturn: null, queueWait: null } } });
  recentSoon();   // (a turn of boxes typed earlier adds no box of its own)
  setTimeout(() => pushMem(), 3000); // the new claude process shows up on the meter
  try {
    host.send(JSON.stringify({ type: "run", session: id, prompt, history, cap, rid, boxKeys: promptBoxes.map((b) => b.key),
      trim: (s.trim && s.trim.text) ? s.trim : null,  // pending tail-zap: daemon cuts the file in place before resuming
      meta: { cwd: s.cwd || "", model: s.model || "", systemPrompt: s.systemPrompt || "",
              systemMode: s.systemMode || "append", tools: s.tools || "",
              useClaudeMd: !!s.useClaudeMd, useMemory: s.useMemory !== false, useSkills: s.useSkills !== false,
              claudeSessionId: s.claudeSessionId || null, sidHost: s.sidHost || null, sidRunner: s.sidRunner || null, dirty: !!s.dirty,
              forkNext: !!s.forkNext, token: Number(s.token) || null } }));
  } catch (_) {
    apply({ sessions: { [id]: { running: false, state: "ready", runBoxKeys: null } } });
    return parkRun(id, s.host + " dropped off");
  }
  return true;
}

// ---------- 🕘 recent prompts: what was asked lately, across every plane ----------
// doc.recent = the last RECENT_MAX prompts, newest first: [{id, title, ts, text, reply, gone?}]. A prompt is a run of
// user boxes next to each other (as one turn carries them); `reply` is the first line of the last ai box that
// follows it (null while its turn flies). Not prompts: ⏰ timer wakes, ⛽ pump messages, 🧭 briefings, 📋 whiteboard notes,
// 🔥 ember tells. It is rebuilt from the planes' boxes whenever a user box is added or a turn starts or lands; a prompt whose plane was removed
// since stays on the list (gone: true) until newer ones push it off. A ⚡ quick plane's file gets it as {recent}.
const RECENT_MAX = 20, RECENT_TEXT = 300, RECENT_REPLY = 240;
const clip = (t, n) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
function recentOf(id, s) {
  const out = []; let cur = null, prev = null;
  for (const b of orderedBoxes(s)) {
    if (b.role === "user") {
      const auto = b.pump || b.brief || b.board || /^🔥 ember /.test(b.text || "") ||
        (prev && prev.role === "tool" && prev.sys && /^⏰ timer wake/.test(prev.text || ""));
      if (auto) cur = null;
      else if (cur && prev && prev.role === "user") cur.text += "\n" + (b.text || "");
      else out.push(cur = { id, title: s.title || id, ts: b.ts || 0, text: b.text || "", reply: null });
    } else if (b.role === "ai" && cur) cur.reply = (String(b.text || "").split("\n").find((l) => l.trim()) || "").trim() || null;
    prev = b;
  }
  if (s.running && cur) cur.reply = null;   // mid-flight ai boxes are progress notes, not the answer
  return out.slice(-RECENT_MAX);
}
function buildRecent() {
  const all = [], ss = doc[0].sessions || {};
  for (const [id, s] of Object.entries(ss)) if (isObj(s) && !s.kind && isObj(s.messages)) all.push(...recentOf(id, s));
  for (const e of Array.isArray(doc[0].recent) ? doc[0].recent : []) if (isObj(e) && !isObj(ss[e.id])) all.push({ ...e, gone: true });
  const list = all.sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, RECENT_MAX)
    .map((e) => ({ ...e, text: clip(e.text, RECENT_TEXT), reply: e.reply ? clip(e.reply, RECENT_REPLY) : null }));
  if (JSON.stringify(list) !== JSON.stringify(doc[0].recent || null)) apply({ recent: list });
}
let recentTimer = null;
function recentSoon() { if (!recentTimer) recentTimer = setTimeout(() => { recentTimer = null; try { buildRecent(); } catch (e) { log("recent: " + e.message); } }, 1000); }
setTimeout(recentSoon, 0);

// capability flags the page checks before using newer messages (a hot-reloaded page
// can meet an older tower until the restart)
setTimeout(() => { if (!(doc[0].towerFeatures || {}).ctxtrim) apply({ towerFeatures: { queue: 1, pump: 1, icons: 1, ctxtrim: 1 } }); }, 0);

// ⏭ the queue flies itself: after a clean landing, the trailing unsynced user
// boxes (queued ones + anything ＋-stowed alongside) go out as the next turn.
// A bounce (turn cap, airfield offline), of the queue or of any message you send, parks it with
// s.queueWait; kickQueues retries, longest waiting first, whenever a slot frees on that airfield or its ground
// crew reconnects, and every 15 s for the rest (the cap was raised, the plane moved to another machine).
function autoRun(id) {
  const s = sess(id);
  if (!s || s.running) return;
  if (!pendingTail(s).length) { if (s.queueWait) apply({ sessions: { [id]: { queueWait: null } } }); return; }   // you deleted what was waiting
  const ok = routeRun(id, null, (error) => { const w = "⏭ waiting: " + error; if (s.queueWait !== w) apply({ sessions: { [id]: { queueWait: w } } }); });
  if (ok === true) addBox(id, "tool", "⏭ queued message sent as the next turn", { synced: true, sys: true });
}
function kickQueues(hostName) {
  const since = (s) => (pendingTail(s)[0] || {}).ts || 0;
  Object.entries(doc[0].sessions || {})
    .filter(([, s]) => s && (!hostName || s.host === hostName) && !s.running && typeof s.queueWait === "string" && s.queueWait.startsWith("⏭ waiting"))
    .sort((a, b) => since(a[1]) - since(b[1])).forEach(([id]) => autoRun(id));
}
setInterval(() => kickQueues(), 15_000).unref();

// ---------- plane images: ~/airport/icons/<id>.png, stamped on the plane as iconV ----------
// POST /icon {pass, session, png: base64, meta?} — any PNG ≤ 1 MB (128×128 is
// plenty). GET /icon/<id>.png serves it (public: they're just pictures; ?v= busts caches).
const ICONS = path.join(DIR, "icons");
const safeId = (id) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(id || ""));
function saveIcon(id, b64, meta) {
  if (!safeId(id) || !sess(id)) return "no such session";
  const buf = Buffer.from(String(b64 || ""), "base64");
  if (buf.length < 64 || buf.length > 1_000_000) return "png must be 64 B – 1 MB";
  if (buf.readUInt32BE(0) !== 0x89504e47) return "not a png";
  fs.mkdirSync(ICONS, { recursive: true });
  fs.writeFileSync(path.join(ICONS, id + ".png"), buf);
  const m = meta && typeof meta === "object" ? meta : {};
  apply({ sessions: { [id]: { iconV: Date.now(), iconMeta: JSON.stringify({
    title: String(m.title || sess(id).title || "").slice(0, 200), emoji: String(m.emoji || "").slice(0, 16),
    prompt: String(m.prompt || "").slice(0, 2000), model: String(m.model || "").slice(0, 80), at: Date.now() }) } } });
  return null;
}

// ---------- ⛽ pump: a plane that re-runs the same message, forever, without growing ----------
// s.pumpText = the message. Each pump first zaps the PREVIOUS pump turn (every box from the
// first pump-marked box on) — via ✂ tail-trim when it can (same session id: the base
// transcript survives byte-for-byte, warm cache), else a text rebuild — then sends pumpText
// again as a pump box. So the transcript is always base + one pump: it never needs to compact,
// and the last pump's results stay on screen until the next one.
function routePump(id, fail) {
  const s = sess(id);
  if (!s) return fail("no such session");
  if (!s.pumpText || !String(s.pumpText).trim()) return fail("not a pump plane — set a pump message in its flight plan");
  if (s.running) return fail("already flying — pump again when it lands");
  const all = orderedBoxes(s);
  const from = all.findIndex((b) => b.pump);
  if (from >= 0) {
    const cut = all.slice(from), msgs = {};
    for (const b of cut) msgs[b.key] = null;
    const real = (b) => b.synced && (b.role === "user" || b.role === "ai");
    const p = { messages: msgs };
    const firstReal = cut.find(real);
    if (firstReal) {
      let prevReal = null;
      for (let i = from - 1; i >= 0; i--) if (real(all[i])) { prevReal = all[i]; break; }
      if (!s.dirty && s.claudeSessionId && prevReal && prevReal.role === "ai" && firstReal.role === "user") {
        const texts = [];   // = the prompt routeRun sent for that turn (consecutive user boxes)
        for (const b of cut) { if (!real(b)) continue; if (b.role !== "user") break; texts.push(b.text || ""); }
        p.trim = { text: texts.join("\n\n") };
      } else p.dirty = true;   // no clean cut point (e.g. no base turn): rebuild from what's left
    }
    apply({ sessions: { [id]: p } });
  }
  addBox(id, "user", String(s.pumpText).trim().slice(0, 64 * 1024), { pump: true });
  return routeRun(id, null, fail);
}

// ---------- ⏰ wake timer: a plane that flies itself every N minutes ----------
// s.wakeEvery = minutes (≥ 5; null/0 = off). Once a minute the tower checks each plane:
// due when now ≥ s.lastWakeAt + wakeEvery (setting or changing the interval starts the clock; see wakeTick). A pump plane (pumpText) pumps — the
// transcript never grows; any other plane gets s.wakeText (default "⏰ wake") as a new turn.
// Not due-and-blocked (flying, airfield offline / at its turn cap, usage gate) = no box is
// added and lastWakeAt doesn't move: it just tries again next minute (s.wakeWait says why).
// Gate: s.wakeGate (0–1, default 0.8) — skip while EVERY account's 5h use is ≥ the gate.
// POST /wake {pass, id} fires one wake now (same path, ignores the clock and the gate).
function wakeBlocked(s, useGate) {
  if (s.running) return "flying";
  if (!hostSocket(s.host)) return "airfield '" + (s.host || "?") + "' offline";
  const { cap, flying } = turnsOn(s.host);
  if (flying >= cap) return "airfield at its turn cap (" + flying + "/" + cap + ")";
  if (useGate) {
    const gate = Number(s.wakeGate) > 0 ? Number(s.wakeGate) : 0.8;
    // each account's nearest limit: its 5h window, or its 7d one if it has no 5h window
    const load = (u) => (typeof u.five === "number" ? u.five : typeof u.seven === "number" ? u.seven : null);
    const use = Object.values(doc[0].usage || {}).filter((u) => u && !u.err && load(u) != null);
    if (use.length && use.every((u) => load(u) >= gate)) return "use ≥ " + Math.round(gate * 100) + "% on every account";
  }
  return null;
}
function fireWake(id, useGate) {
  const s = sess(id);
  if (!s || s.kind) return "no such plane";
  const why = wakeBlocked(s, useGate);
  if (why) {
    const w = "⏰ waiting: " + why;
    if (s.wakeWait !== w && why !== "flying") apply({ sessions: { [id]: { wakeWait: w } } });
    return why;
  }
  let err = null;
  const fail = (e) => { err = e; };
  apply({ sessions: { [id]: { lastWakeAt: Date.now(), wakeWait: null } } });
  addBox(id, "tool", "⏰ timer wake", { synced: true, sys: true });
  if (s.pumpText && String(s.pumpText).trim()) routePump(id, fail);
  else routeRun(id, String(s.wakeText || "").trim() || "⏰ wake", fail);
  if (err) { apply({ sessions: { [id]: { wakeWait: "⏰ failed: " + err } } }); log("wake " + id + " failed: " + err); }
  else log("wake " + id);
  return err;
}
// Setting a timer STARTS its clock: the first wake comes one interval later (not "never woken = due now").
// s.wakeArmed = the interval the clock was started for; a new interval, or a timer switched back on, restarts
// the clock. A timer from before this rule (lastWakeAt set, no wakeArmed) keeps its schedule.
function wakeTick() {
  const now = Date.now();
  for (const [id, s] of Object.entries(doc[0].sessions || {})) {
    if (!s || s.kind) continue;
    const every = Number(s.wakeEvery) || 0;
    if (every < 5) { if (s.wakeArmed != null) apply({ sessions: { [id]: { wakeArmed: null } } }); continue; }
    if (s.wakeArmed !== every) {
      const keep = s.wakeArmed == null && Number(s.lastWakeAt) > 0;   // an older timer: just record it
      apply({ sessions: { [id]: keep ? { wakeArmed: every } : { wakeArmed: every, lastWakeAt: now, wakeWait: null } } });
      if (!keep) continue;
    }
    if (now < (Number(s.lastWakeAt) || 0) + every * 60_000) continue;
    fireWake(id, true);
  }
}
setInterval(wakeTick, 60_000).unref();
setTimeout(() => { if (!(doc[0].towerFeatures || {}).wake) apply({ towerFeatures: { wake: 1 } }); }, 0);

// ---------- 🔥 ember tiles: long-running work with a URL (github.com/dglittle/ember, contract v1) ----------
// A tile {kind:"ember", url, owner?, emTold?} sits on the tarmac like a plane but never flies. The tower
// watches the ember's B/state (SSE over HTTP/2: one connection per origin carries every ember there) and
// stamps a small summary on the tile as s.em, at most every 2 s and only on change. beat isn't copied (it
// would rewrite the doc every few seconds); s.em.stalled flips instead (running/paused, beat > 90 s old).
// New `tell` messages go to the owner plane (s.owner, else the ember's own owner.plane if its owner.tower
// is this tower): flown now if it's idle, ⏭ queued if it's flying. s.emTold = the newest tell t already
// handled (persisted, so a restart doesn't resend; a tile without it skips what's already there).
// POST /ember {pass, id, action: stop|pause|resume} (or ws {type:"ember"}) → the ember's B/control.
const http2 = require("http2");
const emberConns = new Map();   // origin → ClientHttp2Session
const emberWatch = new Map();   // tile id → watcher {url, shelf, req, ...}
function emberParse(raw) {
  const u = new URL(raw);
  if (u.protocol !== "https:") throw new Error("ember urls are https");
  const key = new URLSearchParams(u.hash.slice(1)).get("k") || u.searchParams.get("k") || "";
  return { origin: u.origin, base: u.pathname.endsWith("/") ? u.pathname : u.pathname + "/", key };
}
function emberConn(origin) {
  const old = emberConns.get(origin);
  if (old && !old.closed && !old.destroyed) return old;
  const c = http2.connect(origin);
  const drop = () => { if (emberConns.get(origin) === c) emberConns.delete(origin); };
  c.on("error", (e) => { log("ember " + origin + ": " + e.message); drop(); });
  c.on("close", drop); c.on("goaway", drop);
  emberConns.set(origin, c);
  return c;
}
function emberRequest(raw, headers) {
  const p = emberParse(raw);
  return emberConn(p.origin).request(Object.assign({ ":path": p.base + headers.path }, p.key ? { authorization: "Bearer " + p.key } : {},
    Object.fromEntries(Object.entries(headers).filter(([k]) => k !== "path"))));
}
function emberStart(id, url) {
  emberStop(id);
  const w = { url, shelf: [null, null], req: null, timer: null, backoff: 2000, lastData: 0, err: null, stampT: null, lastStamp: 0 };
  emberWatch.set(id, w);
  emberOpen(id, w);
}
function emberStop(id) {
  const w = emberWatch.get(id);
  if (!w) return;
  emberWatch.delete(id);
  clearTimeout(w.timer); clearTimeout(w.stampT);
  const r = w.req; w.req = null;
  if (r) { try { r.close(); } catch (_) {} }
}
function emberOpen(id, w) {
  if (emberWatch.get(id) !== w) return;
  let req;
  try { req = emberRequest(w.url, { path: "state", accept: "text/event-stream" }); }
  catch (e) { return emberRetry(id, w, e.message); }
  w.req = req; w.lastData = Date.now();
  let buf = "", status = 0;
  const gone = (why) => { if (w.req === req) emberRetry(id, w, why); };
  req.setEncoding("utf8");
  req.on("response", (h) => { status = h[":status"]; if (status !== 200) gone("GET state → " + status); });
  req.on("data", (d) => {
    if (status !== 200 || w.req !== req) return;
    w.lastData = Date.now(); buf += d;
    if (buf.length > 4e6) return gone("event too big");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      let ev = "", data = "";
      for (const l of block.split("\n")) {
        if (l.startsWith("event:")) ev = l.slice(6).trim();
        else if (l.startsWith("data:")) data += l.slice(5).trim();
      }
      if (ev !== "shelf" && ev !== "delta") continue;   // ": ping" comments: lastData already moved
      try { if (ev === "shelf") w.shelf = [null, null]; shelf_merge(w.shelf, JSON.parse(data)); } catch (_) { continue; }
      w.backoff = 2000; w.err = null;
      emberSeen(id, w);
    }
  });
  req.on("error", (e) => gone(e.message));
  req.on("close", () => gone("stream closed"));
}
function emberRetry(id, w, why) {
  if (emberWatch.get(id) !== w) return;
  const r = w.req; w.req = null;
  if (r) { try { r.close(); } catch (_) {} }
  w.err = String(why || "lost").slice(0, 200);
  emberSeen(id, w);
  clearTimeout(w.timer);
  w.timer = setTimeout(() => emberOpen(id, w), w.backoff);
  w.backoff = Math.min(w.backoff * 2, 60_000);
}
function emberSummary(w) {
  const s = w.shelf[0] || {}, p = s.progress || {};
  const str = (x, n) => (x == null || x === "" ? null : String(x).slice(0, n));
  const num = (x) => (typeof x === "number" && isFinite(x) ? x : null);
  const live = s.status === "running" || s.status === "paused";
  return {
    title: str(s.title, 200), emoji: str(s.emoji, 16), status: str(s.status, 20),
    done: num(p.done), total: num(p.total), msg: str(p.msg, 200),
    started: num(s.started), ended: num(s.ended), error: str(s.error, 300),
    usd: s.spent ? num(s.spent.usd) : null, budget: s.spent ? num(s.spent.budget) : null,
    // a string, not an object: shelf-merge would keep a dropped control alive
    controls: s.controls && typeof s.controls === "object" ? Object.keys(s.controls).filter((k) => s.controls[k]).join(",") : null,
    stalled: live && num(s.beat) && Date.now() - s.beat > 90_000 ? true : null,
    conn: w.err || (w.shelf[0] ? null : "connecting"),
  };
}
function emberSeen(id, w) {   // stamp soon: at most one stamp per tile per 2 s, the latest state wins
  if (w.stampT) return;
  w.stampT = setTimeout(() => {
    w.stampT = null; w.lastStamp = Date.now();
    const s = sess(id);
    if (!s || s.kind !== "ember" || emberWatch.get(id) !== w) return;
    apply({ sessions: { [id]: { em: emberSummary(w) } } });   // unchanged = no delta, no save
    emberTells(id, w);
  }, Math.max(0, w.lastStamp + 2000 - Date.now()));
}
function sameTower(t) {
  try { return !process.env.AIRPORT_URL || new URL(t).host === new URL(process.env.AIRPORT_URL).host; } catch (_) { return false; }
}
function emberTells(id, w) {
  const s = sess(id), st = w.shelf[0];
  if (!s || !st || !Array.isArray(st.tell)) return;
  const tells = st.tell.filter((x) => x && Number(x.t) > 0).sort((a, b) => a.t - b.t);
  const newest = tells.length ? Number(tells[tells.length - 1].t) : 0;
  if (s.emTold == null) { apply({ sessions: { [id]: { emTold: newest } } }); return; }  // first sight: old news
  const fresh = tells.filter((x) => Number(x.t) > Number(s.emTold));
  if (!fresh.length) return;
  apply({ sessions: { [id]: { emTold: newest } } });
  const o = st.owner && typeof st.owner === "object" ? st.owner : {};
  const owner = s.owner || (o.plane && (!o.tower || sameTower(o.tower)) ? String(o.plane) : null);
  const p = owner && sess(owner);
  const says = () => {
    let bare = s.url; try { const u = new URL(s.url); u.hash = ""; u.searchParams.delete("k"); bare = u.href; } catch (_) {}
    return `🔥 ember "${s.title || st.title || id}" (tile ${id}${st.status ? ", " + st.status : ""}) says:\n`
      + fresh.map((x) => String(x.text || "").slice(0, 4000)).join("\n") + `\n${bare}`;
  };
  if (!p && owner && hangared(owner)) {
    const text = says();
    try { inHangar(owner, () => addBox(owner, "user", text, { queued: true })); log("ember " + id + " → tell " + owner + " (in the hangar: it waits there)"); }
    catch (e) { log("ember " + id + " → tell " + owner + ": " + e.message); }
    return;
  }
  if (!p || p.kind) { if (owner) log("ember " + id + ": owner '" + owner + "' isn't a plane here — tell dropped"); return; }
  const text = says();
  log("ember " + id + " → tell " + owner);
  queueOrRun(owner, text, (error) => apply({ sessions: { [owner]: { queueWait: "⏭ waiting: " + error } } }));
}
// a turn asked for by a page: it hears when that was refused, or has to wait
function fromPage(ws, id, go) {
  const tell = (o) => { try { ws.send(JSON.stringify({ session: id, ...o })); } catch (_) {} };
  const r = go((error) => tell({ type: "run-failed", error }));
  if (r === "queued") tell({ type: "run-queued", ...ranOr(r, id) });
}
// what POST /run, /queue and /pump answer: {ok}, plus {queued, why} when it waits for its airfield
const ranOr = (r, id) => r === "queued" ? { ok: true, queued: true, why: String((sess(String(id)) || {}).queueWait || "").replace(/^⏭ waiting: /, "") + "; it flies by itself as soon as it can" } : { ok: true };
// a message for a plane: ⏭ queued if it's flying, flown now if not (shared by ember tells and POST /queue)
function queueOrRun(id, text, fail) {
  const s = sess(id);
  if (!s) return fail("no such session");
  if (s.kind) return fail("not a plane");
  text = String(text || "").trim().slice(0, 64 * 1024);
  if (!text) return fail("nothing to say");
  if (s.running) { addBox(id, "user", text, { queued: true }); return true; }
  return routeRun(id, text, fail);
}
function emberControl(id, action, cb) {
  const s = sess(id);
  if (!s || s.kind !== "ember") return cb({ ok: false, error: "not an ember tile" });
  if (!["stop", "pause", "resume", "close"].includes(action)) return cb({ ok: false, error: "action: stop|pause|resume|close" });
  emberPost(s.url, action, cb);
}
function emberPost(url, action, cb) {
  let done = false;
  const fin = (r) => { if (!done) { done = true; cb(r); } };
  try {
    const req = emberRequest(url, { path: "control", ":method": "POST", "content-type": "application/json" });
    let out = "";
    req.setEncoding("utf8");
    req.on("data", (d) => { out += d; });
    req.on("end", () => { let j = null; try { j = JSON.parse(out); } catch (_) {} fin(j && typeof j === "object" ? j : { ok: false, error: "bad reply: " + out.slice(0, 100) }); });
    req.on("error", (e) => fin({ ok: false, error: e.message }));
    req.setTimeout(15_000, () => { try { req.close(); } catch (_) {} fin({ ok: false, error: "timeout" }); });
    req.end(JSON.stringify({ action }));
  } catch (e) { fin({ ok: false, error: e.message }); }
}
// watchers follow the doc: a tile added/removed/re-pointed starts/stops/restarts its watcher.
// REMOVING a tile also sends its ember `close` (contract: nobody needs it any more → it stops and exits),
// so finished embers don't linger holding memory. Not when another tile still shows the same URL.
function emberSync() {
  const ss = doc[0].sessions || {};
  for (const [id, w] of emberWatch) {
    const s = ss[id];
    if (s && s.kind === "ember" && s.url === w.url) continue;
    emberStop(id);
    if (!s && !Object.values(ss).some((x) => x && x.kind === "ember" && x.url === w.url))
      emberPost(w.url, "close", (r) => log("ember " + id + " removed → close: " + (r && r.ok ? "ok (" + (r.status || "") + ")" : (r && r.error) || "failed")));
  }
  for (const [id, s] of Object.entries(ss))
    if (s && s.kind === "ember" && typeof s.url === "string" && s.url && !emberWatch.has(id)) emberStart(id, s.url);
}
setTimeout(emberSync, 0);
setInterval(() => {
  emberSync();
  for (const [id, w] of emberWatch) {
    if (w.req && Date.now() - w.lastData > 50_000) emberRetry(id, w, "no ping for 50 s");
    else emberSeen(id, w);   // re-judges stalled
  }
}, 15_000).unref();
setTimeout(() => { if (!(doc[0].towerFeatures || {}).ember) apply({ towerFeatures: { ember: 1 } }); }, 0);

function routeInterrupt(id) {
  const s = sess(id);
  if (!s) return;
  const host = hostSocket(s.host);
  if (host) { try { host.send(JSON.stringify({ type: "interrupt", session: id })); } catch (_) {} }
}

// interrupt runs whose session vanished (deleted from another window mid-flight)
function reapDeleted(before) {
  for (const [id, s] of Object.entries(before))
    if (s && s.running && !sess(id)) {
      const host = hostSocket(s.host);
      if (host) { try { host.send(JSON.stringify({ type: "interrupt", session: id })); } catch (_) {} }
    }
}

// ---------- 🛖 the hangar: planes landed off the tarmac, kept whole ----------
// {type:"hangar", op: land|back|drop, ids} (or POST /hangar). land: the plane leaves the doc for a file of its own,
// <state>/hangar/<id>.json, and doc.hangar[id] keeps a line about it ({title, emoji, iconV, at, host, cwd, flying}).
// back: it's on the tarmac again, every box of it. drop: the file goes, for good.
// A plane that lands mid-turn flies on for LAND_MS, the time the page offers undo, and only then is it stopped. Until
// its turn has ended it's in aloft, and what its crew says about it goes to its own little doc (inHangar), so nothing
// of that turn is lost whenever it comes back.
const HANGAR = path.join(STATE_DIR, "hangar"), LAND_MS = 8000;
const aloft = new Map();   // id → {d: its own doc, at, t: the timer that stops its turn, w: the timer that writes it}
const hangared = (id) => (doc[0].hangar || {})[id];
const hangarFile = (id) => path.join(HANGAR, encodeURIComponent(id) + ".json");
function hangarWrite(id, a) {
  fs.mkdirSync(HANGAR, { recursive: true, mode: 0o700 });
  const f = hangarFile(id);
  fs.writeFileSync(f + ".tmp", JSON.stringify({ id, at: a.at, plane: a.d[0].sessions[id] }), { mode: 0o600 });
  fs.renameSync(f + ".tmp", f);
}
function hangarRead(id) {
  const j = JSON.parse(fs.readFileSync(hangarFile(id), "utf8")), d = [null, null];
  shelf_merge(d, { sessions: { [id]: j.plane } });
  return { d, at: j.at };
}
const hangarLine = (s, at) => ({ title: s.title || null, emoji: s.emoji || null, iconV: s.iconV || null, host: s.host || null, cwd: s.cwd || null, at, flying: s.running ? true : null });
// run fn with a landed plane's own doc in the doc's place: the helpers (sess, addBox, apply…) then work on that plane
function inHangar(id, fn) {
  const a = aloft.get(id) || hangarRead(id), live = doc;
  doc = a.d; inside = true;
  try { fn(); } finally { doc = live; inside = false; }
  const write = () => { try { hangarWrite(id, a); return true; } catch (e) { log("hangar " + id + ": " + e.message); return false; } };
  if (a.d[0].sessions[id].running) {
    aloft.set(id, a);
    if (!a.w) a.w = setTimeout(() => { a.w = null; if (aloft.get(id) === a) write(); }, 1000);
    return;
  }
  if (!write()) { aloft.set(id, a); return; }   // (a full disk: it stays in memory, and the next news or a stop of the tower writes it)
  if (aloft.get(id) === a) { clearTimeout(a.t); clearTimeout(a.w); aloft.delete(id); }
  if (hangared(id).flying) apply({ hangar: { [id]: { flying: null } } });
}
function hangarStop(id) {   // undo's time is up: a turn still flying is stopped (◼, crew away or not)
  const a = aloft.get(id), s = a && a.d[0].sessions[id];
  if (!s) return;
  a.t = null;
  if (!s.running) return;
  const up = !!hostSocket(s.host);
  inHangar(id, () => {
    apply({ sessions: { [id]: up ? { stopping: true } : { running: false, state: "offline", stopOnReturn: s.runId || "?", lastError: "stopped while its ground crew was offline" } } });
    if (up) routeInterrupt(id);
  });
}
function hangarLand(ids) {
  const patch = { sessions: {}, hangar: {} }, at = Date.now();
  let err = null;
  for (const id of new Set(ids)) {
    const s = sess(id);
    if (!s || s.kind) { err = "no such plane"; continue; }
    const d = [null, null];
    shelf_merge(d, { sessions: { [id]: JSON.parse(JSON.stringify(s)) } });
    const a = { d, at, t: null, w: null }, old = hangared(id);
    try {
      if (old) {   // an earlier plane of the same name is in there: it keeps its place under a name of its own
        const k = id + "~" + Number(old.at || 0).toString(36);
        const o = hangarRead(id); o.d[0].sessions[k] = o.d[0].sessions[id]; hangarWrite(k, o);
        aloft.delete(id); patch.hangar[k] = { ...old, flying: null };
      }
      hangarWrite(id, a);
    } catch (e) { err = "couldn't write it to the hangar (" + e.message + "): it stays on the tarmac"; log("hangar " + id + ": " + e.message); continue; }
    if (s.running) { a.t = setTimeout(() => hangarStop(id), LAND_MS); aloft.set(id, a); }
    patch.sessions[id] = null; patch.hangar[id] = hangarLine(s, at);
    log("🛖 landed " + id + (s.running ? " (flying: stops in " + LAND_MS / 1000 + " s)" : ""));
  }
  apply(patch);
  return err;
}
function hangarBack(ids) {
  const patch = { sessions: {}, hangar: {} };
  let err = null;
  for (const id of new Set(ids)) {
    if (!hangared(id)) { err = "it isn't in the hangar"; continue; }
    if (sess(id)) { err = "another plane has its name now: " + id; continue; }
    let a; try { a = aloft.get(id) || hangarRead(id); } catch (e) { err = "couldn't read it: " + e.message; continue; }
    clearTimeout(a.t); clearTimeout(a.w); aloft.delete(id);
    const s = a.d[0].sessions[id], up = !!hostSocket(s.host);
    s.state = !up ? "offline" : s.running ? "processing" : "ready";
    if (Date.now() - a.at > LAND_MS && Number(s.wakeEvery)) { s.lastWakeAt = Date.now(); delete s.wakeWait; }   // ⏰ its clock starts over, instead of every wake it missed being due
    if (!s.running && Object.values(s.messages || {}).some((b) => b && b.queued && !b.synced)) s.queueWait = "held while it was in the hangar; ⚡ sends the queue";
    patch.sessions[id] = s; patch.hangar[id] = null;
    log("🛖 back on the tarmac: " + id);
    setTimeout(() => { if (sess(id) && !hangared(id)) fs.unlink(hangarFile(id), () => {}); }, 5000);   // (the doc is on disk by then)
  }
  apply(patch);
  recentSoon();
  return err;
}
function hangarDrop(ids) {
  const patch = { hangar: {} };
  for (const id of ids) {
    if (!hangared(id)) continue;
    const a = aloft.get(id);
    if (a) { clearTimeout(a.t); clearTimeout(a.w); aloft.delete(id); const h = hostSocket(a.d[0].sessions[id].host); if (h) try { h.send(JSON.stringify({ type: "interrupt", session: id })); } catch (_) {} }
    try { fs.unlinkSync(hangarFile(id)); } catch (e) { if (e.code !== "ENOENT") return e.message; }
    patch.hangar[id] = null;
    log("🛖 deleted from the hangar: " + id);
  }
  apply(patch);
  return null;
}
function hangarOp(op, ids) {
  ids = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === "string" && x);
  if (!ids.length) return "no ids";
  return op === "land" ? hangarLand(ids) : op === "back" ? hangarBack(ids) : op === "drop" ? hangarDrop(ids) : "op: land|back|drop";
}
// at start: the files are the truth. One the doc doesn't list gets its line back; a line without its file goes.
(() => {
  let files = []; try { files = fs.readdirSync(HANGAR).filter((f) => f.endsWith(".json")); } catch (_) {}
  const patch = { hangar: {} }, have = new Set();
  for (const f of files) {
    const id = decodeURIComponent(f.slice(0, -5)); have.add(id);
    if (sess(id)) {   // it's on the tarmac (the tower stopped right after ↩ back, or right after a landing): the doc's copy counts
      if (hangared(id)) patch.hangar[id] = null;
      try { if (orderedBoxes(sess(id)).length >= orderedBoxes(hangarRead(id).d[0].sessions[id]).length) fs.unlinkSync(hangarFile(id)); } catch (e) { log("hangar " + f + ": " + e.message); }
      continue;
    }
    if (hangared(id) && !hangared(id).flying) continue;
    try { const a = hangarRead(id), s = a.d[0].sessions[id]; patch.hangar[id] = hangarLine(s, a.at); if (s.running) aloft.set(id, { ...a, t: null, w: null }); } catch (e) { log("hangar " + f + ": " + e.message); }
  }
  for (const id of Object.keys(doc[0].hangar || {})) if (!have.has(id)) patch.hangar[id] = null;
  apply(patch);
})();
setTimeout(() => { if (!(doc[0].towerFeatures || {}).hangar) apply({ towerFeatures: { hangar: 1 } }); }, 0);

// ---------- page version (clients self-reload when airport.html changes) ----------
let HTML_VER = "";
function hashHtml() {
  try { return crypto.createHash("sha1").update(fs.readFileSync(HTML)).digest("hex").slice(0, 12); }
  catch (_) { return HTML_VER; } // transient read failure (editor mid-save) — keep last known
}
HTML_VER = hashHtml();
apply({ pageVersion: HTML_VER });
apply({ owner: process.env.AIRPORT_OWNER || null }); // whose airport: the 🧭 briefing names them (unset = "the user")
// this machine's own notes for the 🧭 briefing (ports, memory etiquette…): <state>/brief.md, published as
// doc.briefLocal and re-read whenever it changes. Absent = the generic brief only.
const BRIEF_LOCAL = path.join(STATE_DIR, "brief.md");
const loadBriefLocal = () => { let t = null; try { t = fs.readFileSync(BRIEF_LOCAL, "utf8").trim() || null; } catch (_) {} apply({ briefLocal: t }); };
loadBriefLocal();
fs.watchFile(BRIEF_LOCAL, { interval: 5000 }, loadBriefLocal);
apply({ towerHost: process.env.AIRPORT_HOST_NAME || os.hostname().split(".")[0] }); // brief.md is about THIS machine
// ⚡ the quick plane (the ＋ sheet's one-tap plane): one file holds its settings and its system prompt (README
// "Quick planes"). AIRPORT_QUICK names it (default <state>/quick.md); it's published as doc.quick and re-read
// whenever it changes. Absent or empty = no quick button.
const QUICK_FILE = (process.env.AIRPORT_QUICK || path.join(STATE_DIR, "quick.md")).replace(/^~(?=\/|$)/, os.homedir());
const loadQuick = () => { let t = null; try { t = fs.readFileSync(QUICK_FILE, "utf8").trim() || null; } catch (_) {} apply({ quick: t }); };
loadQuick();
fs.watchFile(QUICK_FILE, { interval: 5000 }, loadQuick);
fs.watchFile(HTML, { interval: 2000 }, () => {
  const v = hashHtml();
  if (v && v !== HTML_VER) { HTML_VER = v; apply({ pageVersion: v }); }
});

// ---------- account allowance (rate-limit headers on a 1-token probe) ----------
// The setup-token oauth scope can't read /api/oauth/usage, but every inference
// response carries anthropic-ratelimit-unified-* headers — so a minimal fable
// call per account IS the usage query (fable, not haiku: only a fable call
// reports the 7d_oi = fable-weekly bucket). Polled gently; doc.usage feeds the
// UI; a browser's ↻ sends {type:"usage-probe"} (≤1 per 90 s).
const USAGE_TOKENS = [];
for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_2"])
  if (process.env[k]) USAGE_TOKENS.push(process.env[k]);
let lastUsageFetch = 0;
function fetchUsage(force) {
  if (!USAGE_TOKENS.length) return;
  if (!force && Date.now() - lastUsageFetch < 60_000) return; // throttle post-turn refreshes
  lastUsageFetch = Date.now();
  USAGE_TOKENS.forEach((tok, i) => {
    const req = https.request({
      hostname: "api.anthropic.com", path: "/v1/messages", method: "POST", timeout: 15000,
      headers: { Authorization: "Bearer " + tok, "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
    }, (res) => {
      res.resume();
      const h = res.headers;
      const num = (x) => (x == null ? null : Number(x));
      // the whole unified-* family, verbatim — windows come and go per plan
      // (5h, 7d, maybe month/model someday); the UI discovers them from this.
      // JSON string, not an object: shelf-merge would keep stale keys alive.
      const all = {};
      for (const [k, v] of Object.entries(h)) {
        const m = /^anthropic-ratelimit-unified-(.+)$/.exec(k);
        if (m) all[m[1]] = String(v);
      }
      // any reported window counts (an account can have no 5h window: weekly only, e.g. Oct-30 on account 2);
      // absent windows are null, which also clears stale numbers from an earlier probe
      const entry = Object.keys(all).some((k) => /-utilization$/.test(k)) ? {
        five: num(all["5h-utilization"]),
        fiveReset: (num(all["5h-reset"]) || 0) * 1000 || null,
        seven: num(all["7d-utilization"]),
        sevenReset: (num(all["7d-reset"]) || 0) * 1000 || null,
        status: String(all["status"] || ""),
        hdrs: JSON.stringify(all),
        at: Date.now(), err: null, off: null,
      } : res.statusCode === 403   // the account refuses subscription logins: switched off on its side, not broken
        ? { at: Date.now(), off: true, err: "off: the account refuses subscription logins (http 403)" }
        : { at: Date.now(), err: "no usage headers (http " + res.statusCode + ")" };
      apply({ usage: { [String(i + 1)]: entry } });
    });
    req.on("error", (e) => apply({ usage: { [String(i + 1)]: { at: Date.now(), err: e.message } } }));
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(JSON.stringify({ model: "claude-fable-5", max_tokens: 1,
      system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
      messages: [{ role: "user", content: "hi" }] }));
  });
}
// ---------- ◎ OpenAI (ChatGPT / codex) limits: PASSIVE, never probed ----------
// The codex CLI logs its subscription's rate limits in every token_count event of its session logs
// (~/.codex/sessions/Y/M/D/rollout-*.jsonl on the tower's machine): windows of window_minutes, used_percent,
// resets_at (epoch s). We read the newest entry (newest day folders first, ≤ 40 files, 512 KB tails), so the numbers
// are as fresh as the last codex run; `at` says when that was. doc.codexUsage is a JSON string (no stale keys)
// and is only rewritten when it changes. Deliberately passive: no extra calls to OpenAI.
const CODEX_SESS = path.join(os.homedir(), ".codex", "sessions");
function codexLimits() {
  try {
    // newest day folders first (Y/M/D), as far back as it takes: codex may not have run for days
    const ls = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch (_) { return []; } };
    const files = [];
    for (const y of ls(CODEX_SESS)) for (const m of ls(path.join(CODEX_SESS, y))) for (const dd of ls(path.join(CODEX_SESS, y, m))) {
      if (files.length >= 40) break;
      const dir = path.join(CODEX_SESS, y, m, dd);
      const day = ls(dir).filter((n) => n.endsWith(".jsonl")).map((n) => { try { return { p: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs }; } catch (_) { return null; } }).filter(Boolean);
      files.push(...day.sort((a, b) => b.mtime - a.mtime));
    }
    for (const f of files.slice(0, 40)) {
      const fd = fs.openSync(f.p, "r"), size = fs.fstatSync(fd).size, len = Math.min(size, 512 * 1024), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"') || !lines[i].includes('"used_percent"')) continue;
        let o; try { o = JSON.parse(lines[i]); } catch (_) { continue; }
        const rl = o.payload && o.payload.rate_limits;
        if (!rl || !rl.primary) continue;
        const win = (w) => w && typeof w.used_percent === "number" ? { min: Number(w.window_minutes) || 0, used: w.used_percent, reset: (Number(w.resets_at) || 0) * 1000 || null } : null;
        return { at: new Date(o.timestamp).getTime() || f.mtime, plan: rl.plan_type || null,
          windows: [win(rl.primary), win(rl.secondary)].filter(Boolean).sort((x, y) => x.min - y.min),
          reached: rl.rate_limit_reached_type || null };
      }
    }
  } catch (_) {}
  return null;
}
// codex may run on any machine: each ground crew reports its own machine's newest reading ({type:"codex"}), and the
// tower reads its own; the NEWEST wins (never blank a known reading), tagged with the machine it came from
function takeCodexUsage(d, host) {
  if (!d || !d.at || !Array.isArray(d.windows)) return;
  let cur = null; try { cur = JSON.parse(doc[0].codexUsage || "null"); } catch (_) {}
  if (cur && (cur.at || 0) > d.at) return;
  apply({ codexUsage: JSON.stringify(Object.assign({}, d, { host: host || cur && cur.host || null })) });
}
const pushCodexUsage = () => takeCodexUsage(codexLimits(), process.env.AIRPORT_HOST_NAME || os.hostname().split(".")[0]);
setInterval(pushCodexUsage, 60_000).unref();
setTimeout(pushCodexUsage, 2000);

setInterval(() => fetchUsage(false), 10 * 60 * 1000);
setTimeout(() => fetchUsage(true), 3000);

// ---------- box meter: RAM · swap · claude processes ----------
// The tower's own machine (the box): /proc/meminfo + RSS of every claude (and codex)
// process on it — airport turns, other tools' turns, interactive sessions alike.
// NOT in the shelf doc (would rewrite airport-data.json every 10 s): a plain
// {type:"mem"} message to browsers — on connect, every 10 s while any are
// connected, and right when a turn starts/ends.
const { execFile } = require("child_process");
function memSample(cb) {
  const mi = {};
  try { for (const l of fs.readFileSync("/proc/meminfo", "utf8").split("\n")) { const m = l.match(/^(\w+):\s+(\d+)/); if (m) mi[m[1]] = +m[2] * 1024; } } catch (_) {}
  execFile("ps", ["-eo", "pid=,rss=,comm=,args="], { timeout: 5000, maxBuffer: 10e6 }, (err, out) => {
    const procs = { claude: { n: 0, rss: 0 }, codex: { n: 0, rss: 0 } }, all = [];
    for (const l of String(out || "").split("\n")) {
      const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/); if (!m) continue;
      const k = m[3] === "claude" || /claude-cli|\/bin\/claude(\s|$)/.test(m[4]) ? "claude"
        : m[3] === "codex" || /\/codex(\s|$)/.test(m[4]) ? "codex" : null;
      if (k) { procs[k].n++; procs[k].rss += +m[2] * 1024; }
      all.push({ pid: +m[1], rss: +m[2] * 1024, comm: m[3], args: m[4] });
    }
    // the biggest processes, named by their folder + script ("report-v5 · server.js"): who's eating the box
    const top = all.sort((a, b) => b.rss - a.rss).slice(0, 5).map((p) => {
      let cwd = ""; try { cwd = fs.readlinkSync("/proc/" + p.pid + "/cwd"); } catch (_) {}
      const script = (p.args.split(/\s+/).find((a) => /\.(c|m)?js$|\.py$/.test(a)) || "").split("/").pop();
      const kind = p.comm === "claude" || /claude-cli|\/bin\/claude(\s|$)/.test(p.args) ? "claude" : p.comm;
      return { pid: p.pid, rss: p.rss, comm: kind, script, cwd };
    });
    cb({ type: "mem", at: Date.now(), host: process.env.AIRPORT_HOST_NAME || os.hostname().split(".")[0],
      total: mi.MemTotal || os.totalmem(), avail: mi.MemAvailable ?? os.freemem(),
      swapTotal: mi.SwapTotal || 0, swapFree: mi.SwapFree || 0, load: os.loadavg(), cpus: os.cpus().length, procs, top });
  });
}
const browsers = () => [...clients].filter((c) => c._role === "browser" && c.readyState === 1);
function pushMem(only) {
  const to = only ? [only] : browsers();
  if (!to.length) return;
  memSample((d) => { const s = JSON.stringify(d); for (const c of to) { try { c.send(s); } catch (_) {} } });
  // the other machines' claude counts: ask their ground crews; each answer goes to the browsers as {type:"procs", host}
  for (const c of clients) if (c._role === "host" && c._host !== TOWER_HOST && c.readyState === 1) { try { c.send('{"type":"procs"}'); } catch (_) {} }
}
const TOWER_HOST = process.env.AIRPORT_HOST_NAME || os.hostname().split(".")[0];
function relayProcs(host, procs) {
  const one = (p) => ({ n: Math.max(0, Number(p && p.n) || 0), rss: Math.max(0, Number(p && p.rss) || 0) }), p = procs || {};
  const s = JSON.stringify({ type: "procs", at: Date.now(), host, procs: { claude: one(p.claude), codex: one(p.codex) } });
  for (const c of browsers()) { try { c.send(s); } catch (_) {} }
}
setInterval(() => pushMem(), 10_000).unref();

// ---------- whisper (OpenAI) ----------
function openaiKey() {
  return process.env.OPENAI_API_KEY || null; // env or ~/.airport/.env (loaded above)
}
// ☁︎ transcription. Default model: gpt-4o-mini-transcribe (about half whisper-1's price, and better);
// AIRPORT_TRANSCRIBE_MODEL overrides. A `prompt` carries the airport's vocabulary (the owner's name plus every
// plane's id and title), so names like "pr209" come out spelled the way the tarmac spells them. If the
// model refuses a clip (format, size), it retries once on whisper-1.
const TRANSCRIBE_MODEL = process.env.AIRPORT_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe";
function transcribeVocab() {
  // the transcribers only read the first ~224 tokens of a prompt: owner, then plane ids, then titles, ≤ ~520 chars
  const ss = Object.entries(doc[0].sessions || {}).filter(([, s]) => s);
  const words = new Set();
  if (process.env.AIRPORT_OWNER) words.add(process.env.AIRPORT_OWNER);
  for (const [id, s] of ss) if (s.kind !== "tarmac") words.add(id);   // (a ▦ tarmac's id is random; its title counts)
  for (const [id, s] of ss) {
    const t = String(s.title || (s.em && s.em.title) || "").replace(/[^\p{L}\p{N} #+._-]/gu, " ").replace(/\s+/g, " ").trim();
    if (t && t.toLowerCase() !== id) words.add(t.slice(0, 40));
  }
  let out = "Vocabulary: ";
  for (const w of words) { if (out.length + w.length > 520) break; out += w + ", "; }
  return out.replace(/, $/, ".");
}
function whisper(body, contentType, cb, model) {
  const key = openaiKey();
  if (!key) return cb({ status: 501, error: "no OPENAI_API_KEY (env or ~/.airport/.env)" });
  model = model || TRANSCRIBE_MODEL;
  const boundary = "----airport" + crypto.randomBytes(8).toString("hex");
  const ct = String(contentType || "audio/webm");
  const ext = /mp4|m4a/.test(ct) ? "mp4" : /ogg/.test(ct) ? "ogg" : /mpeg|mp3/.test(ct) ? "mp3" : /wav/.test(ct) ? "wav" : "webm";
  const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const pre = Buffer.from(field("model", model) + field("prompt", transcribeVocab()) +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\n` +
    `Content-Type: ${ct}\r\n\r\n`);
  const post = Buffer.from(`\r\n--${boundary}--\r\n`);
  const payload = Buffer.concat([pre, body, post]);
  const t0 = Date.now();
  const req = https.request({
    hostname: "api.openai.com", path: "/v1/audio/transcriptions", method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "multipart/form-data; boundary=" + boundary, "Content-Length": payload.length },
  }, (res) => {
    let out = "";
    res.on("data", (d) => (out += d));
    res.on("end", () => {
      let j = null; try { j = JSON.parse(out); } catch (_) {}
      if (j && j.text != null) { log(`☁︎ ${model}: ${body.length} B → ${j.text.length} chars in ${Date.now() - t0} ms`); return cb({ status: 200, text: j.text, model }); }
      const err = (j && j.error && j.error.message) || out.slice(0, 200);
      if (model !== "whisper-1") { log(`☁︎ ${model} refused (${err.slice(0, 120)}) → whisper-1`); return whisper(body, contentType, cb, "whisper-1"); }
      cb({ status: 502, error: err });
    });
  });
  req.on("error", (e) => cb({ status: 502, error: e.message }));
  req.end(payload);
}

// ---------- 🎙 dictation: rolling chunks × several transcription engines, then a merge ----------
// The page's full-screen dictation view cuts the recording at each pause and sends every chunk here. Each
// chunk goes to all the chosen engines in parallel (answers stream back as NDJSON, one line per engine as it
// finishes); then /dictate/merge has a small model merge the versions into the most likely words, spelled the
// tarmac's way (plane ids, owner). Audio is never written to disk. Needs OPENAI_API_KEY.
//   GET  /dictate/vocab?pass=                         → {owner, words[]}
//   POST /dictate/chunk?pass=&engines=a,b&prompt=     raw audio → NDJSON {engine, text|error, ms}
//   POST /dictate/merge?pass=  {versions:{engine:text}, prev, vocab[]} → {text, ms, model}
const DICT_ENGINES = ["whisper-1", "gpt-4o-mini-transcribe", "gpt-4o-transcribe", "gpt-transcribe"];
const DICT_MERGE_MODEL = process.env.AIRPORT_DICTATE_MERGE_MODEL || "gpt-5.4-nano";
function dictVocab() {
  const words = new Map();   // lowercase → spelling: plane ids first, then titles (emoji stripped)
  const add = (w) => { w = String(w || "").replace(/[^\p{L}\p{N}#._\- ]+/gu, "").trim();
    if (w.length > 1 && w.length < 30 && !words.has(w.toLowerCase())) words.set(w.toLowerCase(), w); };
  const ss = Object.entries(doc[0].sessions || {}).filter(([, s]) => s);
  for (const [id, s] of ss) if (s.kind !== "tarmac") add(id);
  for (const [, s] of ss) add(s.title || (s.em && s.em.title));
  return { owner: process.env.AIRPORT_OWNER || "", words: [...words.values()].slice(0, 80) };
}
async function dictTranscribe(model, buf, type, prompt) {
  const ext = /mp4|m4a|aac/.test(type) ? "mp4" : /ogg/.test(type) ? "ogg" : /wav/.test(type) ? "wav" : /mpeg|mp3/.test(type) ? "mp3" : "webm";
  const fd = new FormData();
  fd.append("model", model);
  fd.append("file", new Blob([buf], { type }), "chunk." + ext);
  if (prompt) fd.append("prompt", prompt);
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { Authorization: "Bearer " + openaiKey() }, body: fd, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.text == null) throw new Error((j.error && j.error.message) || "HTTP " + r.status);
  return j.text.trim();
}
async function dictMerge({ versions, prev, vocab }) {
  const lines = Object.entries(versions || {}).filter(([, t]) => t && String(t).trim()).map(([e, t]) => `[${e}] ${String(t).trim()}`);
  if (!lines.length) return "";
  const sys = "You merge several speech-to-text versions of ONE chunk of a dictated message (to a coding agent) into the most likely exact words. " +
    "When a word or phrase matches a vocabulary entry, use the vocabulary's exact spelling AND case (e.g. 'pr42', 'web-ui', 'npm', not 'PR42', 'Web UI', 'NPM'). Never rephrase, summarize, answer or add anything. " +
    "Keep the speaker's words; fix only misrecognitions, numbers and punctuation. Output only the merged text.";
  const user = `Vocabulary: ${(Array.isArray(vocab) ? vocab : []).slice(0, 120).join(", ")}\nPrevious text: ${prev ? "…" + String(prev).slice(-300) : "(none)"}\nVersions:\n${lines.join("\n")}`;
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST", headers: { Authorization: "Bearer " + openaiKey(), "Content-Type": "application/json" },
    body: JSON.stringify({ model: DICT_MERGE_MODEL, reasoning_effort: "none", messages: [{ role: "system", content: sys }, { role: "user", content: user }] }),
    signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || "HTTP " + r.status);
  return String((j.choices && j.choices[0] && j.choices[0].message.content) || "").trim();
}
async function dictChunk(res, buf, type, url) {
  const engines = (url.searchParams.get("engines") || "").split(",").filter((e) => DICT_ENGINES.includes(e));
  const prompt = (url.searchParams.get("prompt") || "").slice(0, 900);
  res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
  const t0 = Date.now(), times = {};
  await Promise.all(engines.map(async (e) => {
    let line;
    try { line = { engine: e, text: await dictTranscribe(e, buf, type, prompt), ms: Date.now() - t0 }; }
    catch (err) { line = { engine: e, error: err.message, ms: Date.now() - t0 }; }
    times[e] = line.error ? "err" : line.ms;
    try { res.write(JSON.stringify(line) + "\n"); } catch (_) {}
  }));
  res.end();
  log(`🎙 chunk ${buf.length} B · ${Object.entries(times).map(([e, t]) => e.replace(/^gpt-/, "") + " " + t).join(" · ")}`);
}

const SW_JS = `// airport's service worker (served by the tower): keeps the last copy of the page for offline reloads
const C = "airport-page-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.method !== "GET" || r.mode !== "navigate") return;   // only the page itself; the rest goes straight out
  e.respondWith((async () => {
    const c = await caches.open(C);
    try {
      const res = await fetch(r, { signal: AbortSignal.timeout(6000) });
      if (res.ok) c.put("/", res.clone());
      return res;
    } catch (_) {
      return (await c.match("/")) || new Response("airport: offline, and no saved copy of the page yet", { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  })());
});
`;

// ---------- 📱 devices: one random key per browser, paired by QR ----------
// The page keeps its key where it used to keep the passphrase and sends it as `pass`, so every
// browser path accepts master pass OR a device key; host (ground crew) auth needs the master pass.
// Pairing: an authed page POSTs /pair/new → a fresh key, unclaimed, good for PAIR_MS; the QR is
// <tower>/#pair=<key> (the #fragment never reaches a server). The first auth with it claims it.
// Only sha256(key) is stored, in ~/.airport/devices.json (600). Revoke = delete + drop its sockets.
//   POST /pair/new {pass, name?} → {key, url, svg, expires}  ·  POST /devices {pass} → {devices[]}
//   POST /devices/revoke {pass, id}  ·  POST /devices/rename {pass, id, name}
// Guess limit: FAIL_MAX failed auths per IP per hour, then that IP is refused until they age out.
const DEVICES = path.join(STATE_DIR, "devices.json");
const PAIR_MS = 5 * 60_000;
let devices = {};
try { devices = JSON.parse(fs.readFileSync(DEVICES, "utf8")) || {}; } catch (_) {}
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function saveDevices() {
  const tmp = DEVICES + ".tmp";
  try { fs.writeFileSync(tmp, JSON.stringify(devices, null, 1), { mode: 0o600 }); fs.renameSync(tmp, DEVICES); }
  catch (e) { log("📱 devices save failed: " + e.message); }
}
function sameSecret(a, b) {
  a = Buffer.from(String(a)); b = Buffer.from(String(b));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function deviceId(p) { // → id of a live device key, or null
  if (typeof p !== "string" || p.length < 40) return null;
  const h = sha(p);
  for (const [id, d] of Object.entries(devices))
    if (d && d.hash === h) return (d.claimed || Date.now() - d.created < PAIR_MS) ? id : null;
  return null;
}
// first use claims it: the QR's key is swapped for a fresh one only this browser ever sees (returned →
// sent to the page as "rekey"), so a photo of the QR is worthless once it's been used. Later uses bump lastSeen.
function touchDevice(id, ip, name) {
  const d = devices[id]; if (!d) return null;
  const first = !d.claimed;
  let key = null;
  if (first) {
    key = crypto.randomBytes(32).toString("base64url");
    d.hash = sha(key); d.claimed = Date.now(); if (name) d.name = String(name).slice(0, 60);
  }
  d.lastSeen = Date.now(); d.ip = ip;
  saveDevices();
  if (first) {
    log(`📱 device joined: ${d.name} (${id}) from ${ip}`);
    for (const c of clients) if (c._role === "browser") { try { c.send(JSON.stringify({ type: "device-joined", id, name: d.name })); } catch (_) {} }
  }
  return key;
}
setInterval(() => { // unclaimed keys past their 5 minutes are gone
  let n = 0;
  for (const [id, d] of Object.entries(devices)) if (d && !d.claimed && Date.now() - d.created > PAIR_MS) { delete devices[id]; n++; }
  if (n) saveDevices();
}, 60_000).unref();
function newDevice(name, by) {
  const key = crypto.randomBytes(32).toString("base64url"); // 43 chars, 256 bits
  const id = crypto.randomBytes(4).toString("hex");
  devices[id] = { hash: sha(key), name: String(name || "new device").slice(0, 60), created: Date.now(), claimed: 0, lastSeen: 0, ip: "", by: by || "" };
  saveDevices();
  return { id, key };
}
function qrSvg(text) {
  const qr = require("./vendor/qrcode.js")(0, "M");
  qr.addData(text); qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });
}
function deviceList() {
  return Object.entries(devices).filter(([, d]) => d && d.claimed)
    .map(([id, d]) => ({ id, name: d.name, claimed: d.claimed, lastSeen: d.lastSeen, ip: d.ip }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
}
function dropDevice(id) {
  delete devices[id]; saveDevices();
  for (const c of clients) if (c._dev === id) { try { c.send(JSON.stringify({ type: "auth-failed" })); c.close(); } catch (_) {} }
}
const FAIL_MAX = 10, FAIL_WINDOW = 3600_000;
const fails = new Map(); // ip → [t, …]
function failsOf(ip) {
  const a = (fails.get(ip) || []).filter((t) => Date.now() - t < FAIL_WINDOW);
  if (a.length) fails.set(ip, a); else fails.delete(ip);
  return a;
}
// this machine's own addresses (its crew + scripts dial the public name, so they arrive from the public ip)
const selfIps = new Set(["127.0.0.1", "::1"]);
for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) selfIps.add(a.address);
try {
  const selfHost = new URL(String(process.env.AIRPORT_SERVER || "").replace(/^ws/, "http")).hostname;
  if (selfHost) require("dns").lookup(selfHost, { all: true }, (e, addrs) => { for (const a of addrs || []) selfIps.add(a.address); });
} catch (_) {}
function ipOf(req) { return String((req && req.socket && req.socket.remoteAddress) || "?").replace(/^::ffff:/, ""); }
// → "master" | "device:<id>" | null — the one gate for every browser/script path.
// opts.seen: bump the device's lastSeen (ws connects do; per-request http doesn't, to spare the disk)
// opts.claim: may claim an unclaimed (QR) key — ws browser auth and /auth only, since they can hand the
//   fresh key back (opts.newKey); everywhere else an unclaimed key is just refused
function authAs(p, ip, opts) {
  if (!PASS) return "master"; // yard mode: no passphrase configured
  if (!selfIps.has(ip) && failsOf(ip).length >= FAIL_MAX) return null; // this machine is never locked out
  if (typeof p === "string" && p && sameSecret(p, PASS)) return "master";
  const id = deviceId(p);
  if (id) {
    if (!devices[id].claimed) {
      if (!(opts && opts.claim)) return null;
      opts.newKey = touchDevice(id, ip, opts.name);
    } else if (opts && opts.seen) touchDevice(id, ip);
    return "device:" + id;
  }
  if (p) { // an empty pass is a page asking "do I need one?", not a guess
    const a = failsOf(ip); a.push(Date.now()); fails.set(ip, a); const n = a.length;
    log(`🔒 bad auth from ${ip} (${n}/${FAIL_MAX} this hour)${n >= FAIL_MAX ? " — refusing this ip for the hour" : ""}`);
  }
  return null;
}

// ---------- http ----------
const bootT = Date.now();
function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}
const handler = (req, res) => {
  const url = new URL(req.url, "http://x");
  const ip = ipOf(req);
  let who = null; // set by okPass: "master" | "device:<id>"
  const okPass = (p) => !!(who = authAs(p, ip));
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/airport.html")) {
    try {
      const html = fs.readFileSync(HTML, "utf8").replaceAll("__PAGE_VER__", HTML_VER);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(html);
    } catch (_) { res.writeHead(404); return res.end("airport.html missing"); }
  }
  if (req.method === "GET" && url.pathname.startsWith("/icon/")) {
    const id = url.pathname.slice(6).replace(/\.png$/, "");
    if (!safeId(id)) { res.writeHead(404); return res.end(); }
    try {
      const buf = fs.readFileSync(path.join(ICONS, id + ".png"));
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" });
      return res.end(buf);
    } catch (_) { res.writeHead(404); return res.end(); }
  }
  if (req.method === "GET" && url.pathname.startsWith("/p/")) return servePlaneFile(req, res, url);
  if (req.method === "GET" && url.pathname === "/sw.js") {
    // the page's service worker: page loads only, network-first (6 s), falling back to the last copy, so a
    // reload with no connection still opens airport (with your drafts) instead of a browser error
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "Service-Worker-Allowed": "/" });
    return res.end(SW_JS);
  }
  if (req.method === "GET" && url.pathname === "/pagever") return json(res, 200, { v: HTML_VER });
  if (req.method === "GET" && url.pathname === "/health") {
    // public, so no names: session/host/client details are behind the pass (/doc)
    return json(res, 200, {
      ok: true, service: "airport-tower", version: VERSION,
      uptimeSec: Math.floor((Date.now() - bootT) / 1000), authRequired: !!PASS,
    });
  }
  if (req.method === "GET" && url.pathname === "/dictate/vocab") {
    if (!okPass(url.searchParams.get("pass"))) return json(res, 403, { ok: false });
    return json(res, 200, dictVocab());
  }
  if (req.method === "GET" && url.pathname === "/doc") {
    if (!okPass(url.searchParams.get("pass"))) return json(res, 403, { ok: false });
    // ?lite=1 leaves out every plane's messages except ?open=<id>[,<id>…] (and the boxes a lite page keeps)
    if (url.searchParams.get("lite")) {
      const fake = { _open: new Set(String(url.searchParams.get("open") || "").split(",").filter((id) => id && sess(id))), _known: new Map() };
      return json(res, 200, { ok: true, doc: liteDoc(fake), lite: true });
    }
    return json(res, 200, { ok: true, doc });
  }
  if (req.method === "POST") {
    const chunks = [];
    let size = 0;
    req.on("data", (d) => { size += d.length; if (size > 26_000_000) req.destroy(); else chunks.push(d); });
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (url.pathname === "/dictate/chunk" || url.pathname === "/dictate/merge") {
        if (!okPass(url.searchParams.get("pass"))) return json(res, 403, { ok: false, error: "bad pass" });
        if (!openaiKey()) return json(res, 501, { ok: false, error: "no OPENAI_API_KEY (env or ~/.airport/.env)" });
        if (url.pathname === "/dictate/chunk")
          return dictChunk(res, body, req.headers["content-type"] || "audio/webm", url).catch((e) => { try { res.end(); } catch (_) {} log("🎙 chunk failed: " + e.message); });
        let jb = {}; try { jb = JSON.parse(body.toString("utf8") || "{}"); } catch (_) { return json(res, 400, { ok: false, error: "bad json" }); }
        const t0 = Date.now();
        return dictMerge(jb).then((text) => json(res, 200, { ok: true, text, ms: Date.now() - t0, model: DICT_MERGE_MODEL }))
          .catch((e) => json(res, 502, { ok: false, error: e.message }));
      }
      if (url.pathname === "/whisper") {
        if (!okPass(url.searchParams.get("pass"))) return json(res, 403, { ok: false });
        return whisper(body, req.headers["content-type"] || "audio/webm", (r) =>
          json(res, r.status, r.status === 200 ? { ok: true, text: r.text, model: r.model } : { ok: false, error: r.error }));
      }
      let j = {};
      try { j = JSON.parse(body.toString("utf8") || "{}"); } catch (_) { return json(res, 400, { ok: false, error: "bad json" }); }
      if (url.pathname === "/auth") {
        const o = { claim: true, name: j.name }, ok = !!authAs(j.pass, ip, o);
        return json(res, ok ? 200 : 403, o.newKey ? { ok, key: o.newKey } : { ok });
      }
      if (!okPass(j.pass)) return json(res, 403, { ok: false, error: "bad pass" });
      if (url.pathname === "/pair/new") {
        const { id, key } = newDevice(j.name, who);
        const host = /^[a-z0-9.:\[\]-]+$/i.test(String(req.headers.host || "")) ? req.headers.host : `localhost:${PORT}`;
        const pairUrl = `${CERT ? "https" : "http"}://${host}/#pair=${key}`;
        log(`📱 pairing code made by ${who} (${id}), good for ${PAIR_MS / 60_000} min`);
        return json(res, 200, { ok: true, id, url: pairUrl, svg: qrSvg(pairUrl), expires: Date.now() + PAIR_MS });
      }
      if (url.pathname === "/devices") {
        const me = who && who.startsWith("device:") ? who.slice(7) : null;
        return json(res, 200, { ok: true, me, devices: deviceList() });
      }
      if (url.pathname === "/devices/revoke") {
        const id = String(j.id || "");
        if (!devices[id]) return json(res, 404, { ok: false, error: "no such device" });
        log(`📱 device revoked: ${devices[id].name} (${id}) by ${who}`);
        dropDevice(id);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/devices/rename") {
        const id = String(j.id || "");
        if (!devices[id]) return json(res, 404, { ok: false, error: "no such device" });
        devices[id].name = String(j.name || "").slice(0, 60) || devices[id].name; saveDevices();
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/update") {
        if (!j.patch || typeof j.patch !== "object") return json(res, 400, { ok: false, error: "no patch" });
        const before = { ...(doc[0].sessions || {}) };
        apply(j.patch);
        reapDeleted(before);
        emberSync();
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/icon") {
        const err = saveIcon(String(j.session || ""), j.png, j.meta);
        return err ? json(res, 400, { ok: false, error: err }) : json(res, 200, { ok: true });
      }
      if (url.pathname === "/pump") {
        let failed = null;
        const r = routePump(String(j.id || ""), (e) => { failed = e; });
        return failed ? json(res, 409, { ok: false, error: failed }) : json(res, 200, ranOr(r, j.id));
      }
      if (url.pathname === "/run") {
        let failed = null;
        const r = routeRun(String(j.id || ""), j.text, (e) => { failed = e; });
        return failed ? json(res, 409, { ok: false, error: failed }) : json(res, 200, ranOr(r, j.id));
      }
      if (url.pathname === "/queue") {
        let failed = null;
        const r = queueOrRun(String(j.id || ""), j.text, (e) => { failed = e; });
        return failed ? json(res, 409, { ok: false, error: failed }) : json(res, 200, ranOr(r, j.id));
      }
      if (url.pathname === "/hangar") {
        const err = hangarOp(j.op, j.ids);
        return err ? json(res, 409, { ok: false, error: err }) : json(res, 200, { ok: true });
      }
      if (url.pathname === "/ember")
        return emberControl(String(j.id || ""), String(j.action || ""), (r) => json(res, r && r.ok ? 200 : 409, r));
      if (url.pathname === "/wake") {
        const err = fireWake(String(j.id || ""), false);
        return err ? json(res, 409, { ok: false, error: err }) : json(res, 200, { ok: true });
      }
      return json(res, 404, { ok: false, error: "unknown endpoint" });
    });
    return;
  }
  res.writeHead(404); res.end();
};

// TLS if certs given, plain HTTP otherwise
const CERT = process.env.AIRPORT_TLS_CERT, KEY = process.env.AIRPORT_TLS_KEY;
let server;
if (CERT && KEY) {
  const certs = () => ({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) });
  server = https.createServer(certs(), handler);
  fs.watchFile(CERT, () => {
    try { server.setSecureContext(certs()); log("certs reloaded"); } catch (e) { log("cert reload failed: " + e.message); }
  });
} else {
  server = require("http").createServer(handler);
}

// ---------- ws ----------
const { WebSocketServer } = require("ws");
const wss = new WebSocketServer({ server, perMessageDeflate: false });

wss.on("connection", (ws, req) => {
  const ip = ipOf(req);
  const peerId = crypto.randomBytes(3).toString("hex");
  let authed = false;
  const authTimer = setTimeout(() => { if (!authed) { try { ws.close(); } catch (_) {} } }, 8000);

  ws.on("message", (data) => {
    let m = null; try { m = JSON.parse(data.toString()); } catch (_) { return; }
    if (!m || !m.type) return;
    if (m.type === "ping") return;

    if (m.type === "auth") {
      if (authed) return;
      if (m.role === "host" && authAs(m.pass, ip) === "master" && /^[a-z0-9-]{1,32}$/.test(String(m.host || ""))) {
        authed = true; ws._role = "host"; ws._host = m.host;
        // one daemon per machine: a newer socket for the same host supersedes the old
        for (const c of clients) if (c !== ws && c._role === "host" && c._host === m.host) { try { c.close(); } catch (_) {} }
        clients.add(ws);
        const info = (m.info && typeof m.info === "object") ? { ...m.info } : {};
        // a limbo-aware crew reports flying (turns still running there) and pendingDone
        // (turns that ended while cut off — their run-done is next in its outbox)
        const flying = Array.isArray(info.flying) ? new Set(info.flying.map(String)) : null;
        const pendingDone = new Set(Array.isArray(info.pendingDone) ? info.pendingDone.map(String) : []);
        delete info.flying; delete info.pendingDone;
        clearTimeout(limboTimers[m.host]); delete limboTimers[m.host];
        const patch = { hosts: { [m.host]: Object.assign({ online: true, lastSeen: Date.now() }, info) } };
        patch.sessions = {};
        const stopNow = []; // turns still flying there that nobody wants any more: ◼ while away, or the plane moved
        for (const [id, s] of Object.entries(doc[0].sessions || {})) {
          if (!s) continue;
          const fly = !!(flying && flying.has(id));
          if (fly && (s.stopOnReturn || s.host !== m.host)) stopNow.push(id);
          if (s.host !== m.host || !(s.state === "offline" || s.running || fly)) continue;
          if (fly) { // still in the air — even if this tower had stopped waiting for it: it's flying again
            patch.sessions[id] = { state: "processing", running: true };
            if (s.stopOnReturn) patch.sessions[id].stopping = true;
            else if (!s.running) addBox(id, "tool", `↺ the ground crew on ${m.host} is back and this turn was still flying — it carries on`, { synced: true, sys: true });
            continue;
          }
          patch.sessions[id] = { state: "ready", running: false };   // runnable again
          if (flying && s.running && !pendingDone.has(id))            // the crew came back without that turn: it died
            addBox(id, "tool", "✗ ground crew restarted mid-turn — this run was lost (work already on disk is kept; ⚡ to continue)", { synced: true, err: true });
        }
        for (const id of flying || []) if (hangared(id) && !(aloft.get(id) || {}).t) stopNow.push(id);   // landed meanwhile
        for (const [id, a] of [...aloft]) if (flying && a.d[0].sessions[id].host === m.host && !flying.has(id) && !pendingDone.has(id))
          inHangar(id, () => { apply({ sessions: { [id]: { state: "ready", running: false, stopping: null } } }); addBox(id, "tool", "✗ ground crew restarted mid-turn — this run was lost (work already on disk is kept; ⚡ to continue)", { synced: true, err: true }); });
        apply(patch);
        for (const id of stopNow) { try { ws.send(JSON.stringify({ type: "interrupt", session: id })); } catch (_) {} }
        try { ws.send(JSON.stringify({ type: "hello", acks: 1 })); } catch (_) {} // this tower acks run-done (by turn id)
        setTimeout(() => kickQueues(m.host), 1000); // parked queues on this airfield can fly again
      } else if (m.role === "browser" && (ws._who = authAs(m.pass, ip, (ws._ao = { seen: true, claim: true, name: m.name })))) {
        authed = true; ws._role = "browser";
        if (m.lite) { ws._lite = true; ws._open = new Set(); ws._known = new Map(); }
        if (ws._who.startsWith("device:")) ws._dev = ws._who.slice(7);
        if (ws._ao.newKey) { try { ws.send(JSON.stringify({ type: "rekey", key: ws._ao.newKey })); } catch (_) {} }
        clients.add(ws);
      } else {
        log(`peer=${peerId} bad auth (role=${m.role})`);
        try { ws.send(JSON.stringify({ type: "auth-failed" })); ws.close(); } catch (_) {}
        return;
      }
      clearTimeout(authTimer);
      log(`+ ${ws._role}${ws._host ? ":" + ws._host : ""} peer=${peerId} (${clients.size} clients)`);
      if (ws._lite) {
        for (const id of Array.isArray(m.open) ? m.open.slice(0, 20) : []) if (typeof id === "string" && sess(id)) ws._open.add(id);
        try { ws.send(JSON.stringify({ type: "doc", doc: liteDoc(ws), lite: true, open: [...ws._open] })); } catch (_) {}
      } else { try { ws.send(JSON.stringify({ type: "doc", doc })); } catch (_) {} }
      if (ws._role === "browser") pushMem(ws);
      return;
    }

    if (!authed) return;

    // news about a plane in the hangar goes to its own doc: this same handler runs again, with that one in place
    if (ws._role === "host" && ["addbox", "run-done", "run-busy"].includes(m.type) && typeof m.session === "string" && !sess(m.session) && hangared(m.session)) {
      try { inHangar(m.session, () => ws.emit("message", data)); } catch (e) { log("hangar " + m.session + ": " + e.message); }
      return;
    }
    if (m.type === "hangar" && ws._role === "browser") {
      const error = hangarOp(m.op, m.ids);
      if (error) { try { ws.send(JSON.stringify({ type: "hangar-failed", op: m.op, error })); } catch (_) {} }
      return;
    }
    if (m.type === "update" && m.patch && typeof m.patch === "object") {
      const before = { ...(doc[0].sessions || {}) };
      apply(m.patch);
      reapDeleted(before);
      emberSync();
      return;
    }
    if (m.type === "open" && ws._lite && Array.isArray(m.ids)) { liteOpen(ws, m.ids.slice(0, 20)); return; }
    if (m.type === "usage-probe" && ws._role === "browser") { // header ↻: probe now (at most once per 90 s)
      if (Date.now() - lastUsageFetch >= 90_000) fetchUsage(true); // throttled = no-op; the UI's spinner times out
      return;
    }
    if (m.type === "addbox" && typeof m.session === "string" && typeof m.text === "string") {
      const role = ws._role === "host" ? String(m.role || "ai") : "user";
      if (!["user", "ai", "tool"].includes(role)) return;
      // a turn's own boxes carry {turn, n}: a restarted crew re-reads the turn from the top, so drop
      // the n's this plane already has (s.turnSeen = "turn#n") and anything from a turn that landed
      let more;
      if (ws._role === "host" && typeof m.turn === "string" && Number.isInteger(m.n)) {
        const s = sess(m.session);
        if (!s) return;
        if (String(s.doneTurns || "").split(",").includes(m.turn)) return;
        const [st, sn] = String(s.turnSeen || "").split("#");
        if (st === m.turn && m.n <= Number(sn)) return;
        more = { turnSeen: m.turn + "#" + m.n };
      }
      addBox(m.session, role, m.text.slice(0, 64 * 1024), m.extra && typeof m.extra === "object" ? m.extra : {}, more);
      return;
    }
    // ⏭ queue: flying → stow the box marked queued (auto-runs when the turn lands
    // cleanly); not flying (it landed meanwhile) → just an ordinary ⚡ run
    if (m.type === "queue" && ws._role === "browser" && typeof m.session === "string" && typeof m.text === "string" && m.text.trim()) {
      const s = sess(m.session);
      if (!s) return;
      if (s.running) { addBox(m.session, "user", m.text.trim().slice(0, 64 * 1024), { queued: true }); return; }
      fromPage(ws, m.session, (fail) => routeRun(m.session, m.text, fail));
      return;
    }
    if (m.type === "ember" && ws._role === "browser" && typeof m.session === "string") {
      emberControl(m.session, String(m.action || ""), (r) => {
        if (!r || !r.ok) { try { ws.send(JSON.stringify({ type: "run-failed", session: m.session, error: "ember: " + ((r && r.error) || "control failed") })); } catch (_) {} }
      });
      return;
    }
    if (m.type === "pump" && ws._role === "browser" && typeof m.session === "string") {
      fromPage(ws, m.session, (fail) => routePump(m.session, fail));
      return;
    }
    if (m.type === "run" && ws._role === "browser" && typeof m.session === "string") {
      fromPage(ws, m.session, (fail) => routeRun(m.session, m.text, fail));
      return;
    }
    if (m.type === "procs" && ws._role === "host") { relayProcs(ws._host, m.procs); return; }
    if (m.type === "codex" && ws._role === "host") { takeCodexUsage(m.data, ws._host); return; }
    if (m.type === "run-done" && ws._role === "host" && typeof m.session === "string") {
      const s = sess(m.session);
      // a turn's run-done carries its id: ack it (the crew then deletes the turn's folder), and a repeat
      // (resent after a crew restart, or a lost ack) is only acked again
      const ack = () => { if (typeof m.turn === "string") { try { ws.send(JSON.stringify({ type: "run-done-ack", session: m.session, turn: m.turn })); } catch (_) {} } };
      if (!s) return ack();
      if (typeof m.turn === "string" && String(s.doneTurns || "").split(",").includes(m.turn)) return ack();
      const doneTurns = typeof m.turn === "string" ? [m.turn].concat(String(s.doneTurns || "").split(",").filter(Boolean)).slice(0, 4).join(",") : undefined;
      // a run-done of an EARLIER run than the plane's current one (a turn ◼ stopped here while its crew was
      // away, or left behind on a machine the plane moved from): it only marks the boxes it carried
      if (typeof m.rid === "string" && s.runId && m.rid !== s.runId) {
        const patch = { messages: {} };
        if (doneTurns) patch.doneTurns = doneTurns;
        if (!m.unsent) for (const k of Array.isArray(m.boxKeys) ? m.boxKeys : []) { const b = (s.messages || {})[k]; if (b && !b.synced) patch.messages[k] = { synced: true, queued: null }; }
        if (s.stopOnReturn === m.rid) patch.stopOnReturn = null;
        apply({ sessions: { [m.session]: patch } });
        log(`run-done for an earlier run of ${m.session} (${m.rid}): its boxes only`);
        return ack();
      }
      // sweep: the transcript now reflects the boxes this run CARRIED (runBoxKeys).
      // Unsynced user boxes added mid-flight (⏭ queue, ＋ box) were never seen by the
      // run: they stay pending, and since the run kept appending ai/tool boxes after
      // them, they're re-keyed to the tail so they're the next prompt (not history).
      // A pre-runBoxKeys run (tower restarted mid-flight) falls back to sweep-all.
      const sent = Array.isArray(m.boxKeys) ? new Set(m.boxKeys) : Array.isArray(s.runBoxKeys) ? new Set(s.runBoxKeys) : null;
      const sweep = {};
      const all = orderedBoxes(s), left = [];
      for (const b of all) {
        if (b.synced) continue;
        const carried = !sent || sent.has(b.key);
        if (carried && !m.unsent) sweep[b.key] = b.queued ? { synced: true, queued: null } : { synced: true };
        else if (b.role === "user") left.push(b); // mid-flight box, or a daemon bounce (the CLI never saw it): stays pending
      }
      const atTail = left.every((b, i) => all[all.length - left.length + i].key === b.key);
      if (left.length && !atTail) {
        let n = parseInt(all[all.length - 1].key.slice(1), 10);
        for (const b of left) {
          const { key, ...box } = b;
          sweep[key] = null;
          sweep["m" + String(++n).padStart(6, "0")] = box;
        }
      }
      const queuedLeft = left.filter((b) => b.queued).length;
      // dirty clears only when this run actually reconciled it (a rebuild), or it
      // was never set — a delete/edit landing MID-flight must survive this sweep
      const patch = { running: false, state: "ready", lastRunEndedAt: Date.now(),
        turns: (s.turns || 0) + 1, dirty: !!(s.dirty && !m.synthed), messages: sweep };
      if (m.trimConsumed) patch.trim = null;
      if (!m.unsent) patch.ctxTrim = null; // the CLI ran: ✂ auto-trim's undo window is closed
      // any completed run that didn't consume the trim may have grown the
      // transcript past the cut (zap landed mid-flight, or an old daemon that
      // doesn't know trim) — a stale cut would eat newer turns, so rebuild
      // instead. Failed runs keep the trim: the early bounces (cap busy, cwd
      // error) never touched the CLI, and new daemons report consumption
      // explicitly even for failures.
      else if (s.trim && !m.failed) { patch.trim = null; patch.dirty = true; }
      if (m.token) patch.lastToken = Number(m.token);
      // sidRunner "codex" = claudeSessionId is a codex thread (a gpt-* plane's), not a claude transcript
      if (m.claudeSessionId) { patch.claudeSessionId = m.claudeSessionId; patch.sidHost = m.sidHost || s.host; patch.sidRunner = m.runner || null; }
      // a successful fork turn consumed forkNext (the daemon reported the NEW sid);
      // a failed one keeps it so the next ⚡ re-attempts the branch (never appends to the parent)
      if (s.forkNext) patch.forkNext = m.failed ? true : null;
      // codex reports no running total: the tower keeps one per thread (API-equivalent, like each turn's cost)
      if (m.runner === "codex" && m.stats && m.stats.cost != null)
        m.stats.total = +(((s.sidRunner === "codex" && m.claudeSessionId === s.claudeSessionId) ? Number(s.costTotal) || 0 : 0) + m.stats.cost).toFixed(6);
      if (m.stats) {
        // a model the ground crew can't price yet (newer than its price table) → the rise in the CLI's own running
        // total for this same transcript is this turn's cost (exactly what the CLI charged)
        if (m.stats.cost == null && m.stats.total > 0 && Number(s.costTotal) > 0 && m.stats.total > s.costTotal &&
            (!m.claudeSessionId || m.claudeSessionId === s.claudeSessionId)) m.stats.cost = +(m.stats.total - s.costTotal).toFixed(7);
        patch.lastCost = m.stats.cost == null ? null : m.stats.cost; patch.lastMs = m.stats.ms || 0;
        if (m.stats.total) patch.costTotal = m.stats.total; // the CLI's running total for this transcript
        patch.totalTokens = m.stats.ctx || 0; patch.ctxEst = null;
        patch.hotUntil = Date.now() + HOT_MS;
        // pin the run's stats on its last ai box (per-box statline in the UI)
        if (m.stats.ms || m.stats.cost || m.stats.total) {
          const bs = orderedBoxes(s);
          for (let i = bs.length - 1; i >= 0; i--) if (bs[i].role === "ai") {
            patch.messages[bs[i].key] = Object.assign({}, patch.messages[bs[i].key],
              { stats: { ms: m.stats.ms || 0, cost: m.stats.cost == null ? null : m.stats.cost, total: m.stats.total || 0, v: 2, out: m.stats.out || 0,
                         cread: m.stats.cread || 0, cwrite: m.stats.cwrite || 0 } });
            break;
          }
        }
      }
      patch.lastError = m.failed ? String(m.error || "failed") : null;
      patch.runBoxKeys = null;
      if (doneTurns) { patch.doneTurns = doneTurns; patch.turnSeen = null; }
      patch.stopOnReturn = null;
      // queued boxes fly next only after a clean landing; a failed/◼ interrupted
      // turn holds them (still marked ⏭ queued) until you ⚡
      patch.queueWait = queuedLeft && m.failed ? "held — the last turn " + (s.stopping ? "was stopped" : "failed") + "; ⚡ sends the queue" : null;
      patch.stopping = null;
      apply({ sessions: { [m.session]: patch } });
      ack();
      recentSoon();
      if (queuedLeft && !m.failed) setImmediate(() => autoRun(m.session));
      setImmediate(() => kickQueues(s.host)); // a slot freed on this airfield
      fetchUsage(false); // refresh the allowance gauge after a turn (throttled)
      setTimeout(() => pushMem(), 1500); // its claude process is gone — let the meter see it
      return;
    }
    // the crew refused a run: a turn of this plane is still flying there (the tower had lost track of it).
    // The plane is flying again, and the refused run's message waits as ⏭ queued (it goes when the turn lands)
    if (m.type === "run-busy" && ws._role === "host" && typeof m.session === "string") {
      const s = sess(m.session);
      if (!s || (typeof m.rid === "string" && s.runId && m.rid !== s.runId)) return;
      const patch = { running: true, state: "processing", runId: m.flyingRid || null,
        runBoxKeys: Array.isArray(m.flyingBoxKeys) ? m.flyingBoxKeys : null, messages: {} };
      if (Number(m.flyingSince) > 0) patch.startedAt = Number(m.flyingSince);
      for (const k of s.runBoxKeys || []) { const b = (s.messages || {})[k]; if (b && b.role === "user" && !b.synced) patch.messages[k] = { queued: true }; }
      apply({ sessions: { [m.session]: patch } });
      addBox(m.session, "tool", `⏭ still flying on ${s.host} (an earlier turn) — your message is queued and goes when it lands`, { synced: true, sys: true });
      log(`run-busy ${m.session}: still flying on ${ws._host} — message queued`);
      return;
    }
    // ◼ while the plane's ground crew is away (asleep / offline): land it here now; if the turn is still
    // flying there, it's interrupted when the crew is back (its output still lands)
    if (m.type === "interrupt" && ws._role === "browser" && typeof m.session === "string" && sess(m.session) &&
        sess(m.session).running && !hostSocket(sess(m.session).host)) {
      const s = sess(m.session);
      apply({ sessions: { [m.session]: { running: false, state: "offline", stopping: null, stopOnReturn: s.runId || "?",
        lastError: "stopped while its ground crew was offline" } } });
      addBox(m.session, "tool", `◼ stopped — the ground crew on ${s.host} is offline. If the turn is still flying there, it's stopped when the crew is back, and what it did still lands here.`, { synced: true, sys: true });
      return;
    }
    if (m.type === "interrupt" && ws._role === "browser" && typeof m.session === "string") {
      if (sess(m.session) && sess(m.session).running) apply({ sessions: { [m.session]: { stopping: true } } });
      routeInterrupt(m.session);
      return;
    }
    if (m.type === "fs" && ws._role === "browser" && typeof m.session === "string" && m.reqId) {
      const s = sess(m.session);
      const bounce = (error) => { try { ws.send(JSON.stringify({ type: "fs-res", reqId: m.reqId, ok: false, error })); } catch (_) {} };
      if (!s) return bounce("no such session");
      const host = hostSocket(s.host);
      if (!host) return bounce("ground crew offline");
      fsWaiters.set(m.reqId, ws);
      setTimeout(() => fsWaiters.delete(m.reqId), 30000);
      try { host.send(JSON.stringify({ type: "fs", reqId: m.reqId, session: m.session, cwd: s.cwd || "", op: m.op, rel: m.rel || "", text: m.text, b64: m.b64, ifAbsent: m.ifAbsent, sub: m.sub, hash: m.hash })); }   // (no raw: the viewer only previews images)
      catch (_) { fsWaiters.delete(m.reqId); bounce("host send failed"); }
      return;
    }
    if (m.type === "ctxtrim" && ws._role === "browser" && typeof m.session === "string" && m.reqId) {
      const s = sess(m.session), op = String(m.op || "");
      const bounce = (error) => { try { ws.send(JSON.stringify({ type: "ctxtrim-res", reqId: m.reqId, op, ok: false, error })); } catch (_) {} };
      if (!s || s.kind) return bounce("no such plane");
      if (!["plan", "apply", "undo"].includes(op)) return bounce("unknown op");
      if (s.sidRunner === "codex" || /^gpt-/.test(s.model || "")) return bounce("✂ auto-trim is for Claude planes only, for now (this plane flies on codex)");
      if (!s.claudeSessionId || !s.sidHost) return bounce("no transcript yet: fly a turn first");
      if (s.running) return bounce("the plane is flying: trim after it lands");
      if (s.ctxTrimming) return bounce("already trimming");
      if (op === "undo" && !(s.ctxTrim && s.ctxTrim.backup)) return bounce("nothing to undo (a turn has run since the last trim)");
      if (op !== "undo") {
        if (s.dirty) return bounce("history was edited: the next turn rebuilds a text-only transcript anyway");
        if (s.forkNext) return bounce("this fork hasn't flown yet: its transcript is still its parent's");
        if (s.sidHost !== s.host) return bounce(`the plane moved to ${s.host}: the next turn rebuilds its transcript there anyway`);
      }
      const host = hostSocket(s.sidHost);
      if (!host) return bounce(`the ground crew on ${s.sidHost} (it holds the transcript) is offline`);
      if (!((doc[0].hosts || {})[s.sidHost] || {}).ctxtrim) return bounce(`the ground crew on ${s.sidHost} needs a restart to learn ✂ trim`);
      trimWaiters.set(m.reqId, { ws, session: m.session, op });
      if (op !== "plan") apply({ sessions: { [m.session]: { ctxTrimming: true } } });
      setTimeout(() => {
        if (!trimWaiters.has(m.reqId)) return;
        trimWaiters.delete(m.reqId);
        if (op !== "plan" && sess(m.session)) apply({ sessions: { [m.session]: { ctxTrimming: null } } });
        bounce("the ground crew didn't answer in time");
      }, 60000);
      const t = s.ctxTrim || {};
      try { host.send(JSON.stringify({ type: "ctxtrim", reqId: m.reqId, session: m.session, op, frac: Number(m.frac) || 0,
        cwd: s.cwd || "", sid: s.claudeSessionId, ctx: Number(s.totalTokens) || 0, model: s.model || "",
        undo: op === "undo" ? { backup: t.backup, size: t.size, mtimeMs: t.mtimeMs } : undefined })); }
      catch (_) { trimWaiters.delete(m.reqId); if (op !== "plan") apply({ sessions: { [m.session]: { ctxTrimming: null } } }); bounce("host send failed"); }
      return;
    }
    if (m.type === "ctxtrim-res" && ws._role === "host" && m.reqId) {
      // no waiter (the tower restarted, or the page gave up): a finished apply/undo still lands on the doc
      const w = trimWaiters.get(m.reqId) || (m.op !== "plan" && typeof m.session === "string" ? { ws: null, session: m.session, op: m.op } : null);
      if (!w) return;
      trimWaiters.delete(m.reqId);
      const s = sess(w.session);
      if (s && w.op !== "plan") {
        const patch = { ctxTrimming: null };
        if (m.ok && w.op === "apply") {
          const marked = trimMarks(s, Array.isArray(m.marks) ? m.marks : []);
          patch.messages = {};
          for (const [k, mark] of Object.entries(marked)) patch.messages[k] = { trimmed: mark };
          patch.ctxTrim = { at: Date.now(), backup: m.backup, size: m.size, mtimeMs: m.mtimeMs, frac: m.frac, cut: m.cut,
            before: Number(s.totalTokens) || 0, beforeEst: !!s.ctxEst, hotUntil: s.hotUntil || 0, keys: Object.keys(marked) };
          patch.totalTokens = m.after; patch.ctxEst = true; patch.hotUntil = 0; // the cache prefix is gone: cold
          apply({ sessions: { [w.session]: patch } });
          addBox(w.session, "tool", trimNote(m), { synced: true, sys: true });
          log(`✂ auto-trim ${w.session}: ${m.before} → ~${m.after} (${JSON.stringify(m.counts)}), ${Object.keys(marked).length} box(es) marked`);
          m.marked = Object.keys(marked).length; delete m.marks;
        } else if (m.ok && w.op === "undo") {
          const t = s.ctxTrim || {};
          patch.messages = {};
          for (const k of t.keys || []) if ((s.messages || {})[k]) patch.messages[k] = { trimmed: null };
          patch.totalTokens = t.before || s.totalTokens; patch.ctxEst = t.beforeEst || null; patch.hotUntil = t.hotUntil || 0; patch.ctxTrim = null;
          apply({ sessions: { [w.session]: patch } });
          addBox(w.session, "tool", `✂ auto-trim undone: the original transcript is back (${fmtTokK(t.before)} ctx${t.hotUntil > Date.now() ? ", and its cache is still warm" : ""}).`, { synced: true, sys: true });
          log(`✂ auto-trim undone ${w.session}`);
        } else apply({ sessions: { [w.session]: patch } });
      }
      if (w.ws && w.ws.readyState === 1) { try { w.ws.send(JSON.stringify(m)); } catch (_) {} }
      return;
    }
    // ---- terminals: browser <-> the session's ground crew, tower relays ----
    if (m.type === "term" && ws._role === "browser" && typeof m.termId === "string" && m.termId.length <= 24) {
      if (m.action === "open" && typeof m.session === "string") {
        const s = sess(m.session);
        const bounce = (error) => { try { ws.send(JSON.stringify({ type: "term-exit", termId: m.termId, error })); } catch (_) {} };
        if (!s) return bounce("no such session");
        const host = hostSocket(s.host);
        if (!host) return bounce("ground crew offline");
        termOwners.set(m.termId, { ws, hostName: s.host });
        try { host.send(JSON.stringify({ type: "term", action: "open", termId: m.termId, session: m.session, cwd: s.cwd || "", cols: m.cols, rows: m.rows })); }
        catch (_) { termOwners.delete(m.termId); bounce("host send failed"); }
        return;
      }
      const o = termOwners.get(m.termId);
      if (!o || o.ws !== ws) return;
      const host = hostSocket(o.hostName);
      if (host) { try { host.send(JSON.stringify({ type: "term", action: m.action === "kill" ? "kill" : "in", termId: m.termId, data: typeof m.data === "string" ? m.data.slice(0, 16384) : undefined })); } catch (_) {} }
      if (m.action === "kill") termOwners.delete(m.termId);
      return;
    }
    if ((m.type === "term-data" || m.type === "term-exit") && ws._role === "host" && typeof m.termId === "string") {
      const o = termOwners.get(m.termId);
      if (o && o.ws.readyState === 1) { try { o.ws.send(JSON.stringify(m)); } catch (_) {} }
      if (m.type === "term-exit") termOwners.delete(m.termId);
      return;
    }
    if (m.type === "fs-res" && ws._role === "host" && m.reqId) {
      const waiter = fsWaiters.get(m.reqId);
      fsWaiters.delete(m.reqId);
      if (waiter && waiter.readyState === 1) { try { waiter.send(JSON.stringify(m)); } catch (_) {} }
      return;
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimer);
    if (!clients.delete(ws)) return;
    log(`- ${ws._role || "?"}${ws._host ? ":" + ws._host : ""} peer=${peerId} (${clients.size} clients)`);
    // reap this browser's terminals on the daemons
    for (const [tid, o] of termOwners) {
      if (o.ws !== ws) continue;
      const host = hostSocket(o.hostName);
      if (host) { try { host.send(JSON.stringify({ type: "term", action: "kill", termId: tid })); } catch (_) {} }
      termOwners.delete(tid);
    }
    if (ws._role === "host" && ws._host && !hostSocket(ws._host)) {
      const patch = { hosts: { [ws._host]: { online: false, lastSeen: Date.now() } }, sessions: {} };
      let limbo = false;
      for (const [id, s] of Object.entries(doc[0].sessions || {})) {
        if (!s || s.host !== ws._host || s.state === "offline") continue;
        // running planes keep running (limbo) — the crew may just be reconnecting; armLimbo
        // declares them lost (visibly) only if it stays silent past the grace period
        if (s.running) { limbo = true; patch.sessions[id] = { state: "offline" }; }
        else patch.sessions[id] = { state: "offline", running: false };
      }
      apply(patch);
      if (limbo) armLimbo(ws._host);
      // its PTYs died with it (a superseded socket keeps the daemon process — and
      // its terminals — alive, so this runs only when the host is truly gone)
      for (const [tid, o] of termOwners) {
        if (o.hostName !== ws._host) continue;
        try { o.ws.send(JSON.stringify({ type: "term-exit", termId: tid, error: "ground crew offline" })); } catch (_) {}
        termOwners.delete(tid);
      }
      log(`ground crew '${ws._host}' gone — its sessions offline`);
    }
  });

  ws.on("error", (e) => log(`ws err peer=${peerId}: ${e.message}`));
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") log(`port ${PORT} bound — old tower still up`);
  else log(`server error: ${err.message}`);
});
// "::" = dual-stack: IPv6 natively, IPv4 via mapped addresses (Linux/macOS
// default). IPv6-only client paths (phone hotspots on modern carriers) need
// this plus an AAAA record. AIRPORT_BIND=0.0.0.0 restores the v4-only bind.
const BIND = process.env.AIRPORT_BIND || "::";
server.listen(PORT, BIND, () => {
  const ss = doc[0].sessions || {};
  log(`✈ airport tower ${VERSION} on ${CERT ? "https" : "http"}://[${BIND}]:${PORT} — ${Object.keys(ss).length} session(s), auth ${PASS ? "ON" : "OFF (open)"}, data ${DATA}`);
});

const hangarFlush = () => { for (const [id, a] of aloft) try { hangarWrite(id, a); } catch (_) {} };
process.on("SIGINT", () => { hangarFlush(); try { fs.writeFileSync(DATA, JSON.stringify(doc)); } catch (_) {} process.exit(0); });
process.on("SIGTERM", () => { hangarFlush(); try { fs.writeFileSync(DATA, JSON.stringify(doc)); } catch (_) {} process.exit(0); });
