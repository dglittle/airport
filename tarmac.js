#!/usr/bin/env node
// tarmac.js — a plain CLI over the airport tower, e.g. for a plane that oversees other planes.
// Reads AIRPORT_PASS / AIRPORT_PORT / AIRPORT_URL from the env or ~/.airport/.env (env wins);
// AIRPORT_URL defaults to http://localhost:<port> (set it when the tower runs TLS on a real hostname).
//
//   node ~/airport/tarmac.js ls                     every plane: state, age, last words
//   node ~/airport/tarmac.js show <id> [n]          its last n user/ai boxes (default 6)
//   node ~/airport/tarmac.js say <id> <text…>       add a user box and fly it (fails if flying)
//   node ~/airport/tarmac.js wake <id>              fire its ⏰ wake now (pump planes pump)
//   node ~/airport/tarmac.js new <id> --title T --emoji E [--cwd DIR] [--model M]
//                                [--host H] [--sys FILE] [--wake MIN] [--pump TEXT] [--text FIRST] [--folder F]
//                                                   create a plane (and fly it if --text). --folder = the ▦ tarmac
//                                                   to park it on, by name or id (made if missing; "none" = the
//                                                   airport). Without it, a plane's planes get a tarmac of their
//                                                   own from the third on.
//   node ~/airport/tarmac.js set <id> key=value …   patch plane params (numbers/true/false/null parsed)
//   node ~/airport/tarmac.js usage                  5h / 7d use per account
//   node ~/airport/tarmac.js recent [n]             the last n prompts across every plane, with the first line of each reply
//   node ~/airport/tarmac.js queue <id> <text…>     ⏭ queue a message if it's flying, else fly it now
//   node ~/airport/tarmac.js whiteboard <id> [write|add|tick|untick|edit|clear] …
//                                                   📋 a plane's whiteboard: the pane that stays in view beside its chat
//                                                   (no words after the id: print it, and how to change it)
//   node ~/airport/tarmac.js ember <tile> <url> [--owner PLANE] [--title T] [--emoji E]
//                                                   put an ember (github.com/dglittle/ember) on the tarmac;
//                                                   its new `tell` messages go to --owner as user turns
//   node ~/airport/tarmac.js ember <tile> stop|pause|resume     steer it
//   node ~/airport/tarmac.js pair [name]            📱 a one-use QR (5 min) that lets a new phone/computer in
//   node ~/airport/tarmac.js devices                paired devices · `devices revoke <id>` cuts one off
//
// The tower owns everything; this is just HTTP: GET /doc, POST /update, /run, /wake, /queue, /ember.
const fs = require("fs"), os = require("os"), path = require("path");
let env = ""; try { env = fs.readFileSync(path.join(process.env.AIRPORT_STATE_DIR || path.join(os.homedir(), ".airport"), ".env"), "utf8"); } catch (_) {}
const conf = (k, d) => process.env[k] || (new RegExp("^" + k + "=(\\S+)", "m").exec(env) || [])[1] || d;
const PASS = conf("AIRPORT_PASS", "");
const PORT = conf("AIRPORT_PORT", "7800");
const BASE = conf("AIRPORT_URL", `http://localhost:${PORT}`).replace(/\/+$/, "");
const [cmd, id, ...rest] = process.argv.slice(2);

const post = (p, body) => fetch(BASE + p, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ pass: PASS, ...body }) }).then((r) => r.json());
// open = one plane's boxes only (?lite: every plane's settings + that plane's messages; an older tower sends it all)
const getDoc = (open) => fetch(BASE + "/doc?pass=" + encodeURIComponent(PASS) + (open ? "&lite=1&open=" + encodeURIComponent(open) : "")).then((r) => r.json()).then((j) => j.doc[0]);
const ago = (t) => { if (!t) return "never"; const m = Math.round((Date.now() - t) / 60000);
  return m < 60 ? m + "m" : m < 2880 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d"; };
const boxes = (s) => Object.keys(s.messages || {}).sort().map((k) => s.messages[k]);
const one = (t, n) => String(t || "").replace(/\s+/g, " ").trim().slice(0, n);
function flags(a) { const o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith("--")) o[a[i].slice(2)] = a[i + 1], i++; return o; }

// ---- ▦ tarmacs: a tile {kind:"tarmac", title, x, y, folder?, lead?}; any tile's `folder` = the tarmac it's parked on
// (absent, or not a tarmac = the airport itself), x/y = where on that one ----
const folderOf = (ss, id) => { const f = (ss[id] || {}).folder; return f && ss[f] && ss[f].kind === "tarmac" ? f : ""; };
const spots = (ss, f, not = []) => Object.keys(ss).filter((k) => ss[k] && !not.includes(k) && folderOf(ss, k) === f).map((k) => [ss[k].x ?? 0.5, ss[k].y ?? 0.5]);
const free = (pts, x, y) => pts.every(([a, b]) => Math.max(Math.abs(a - x), Math.abs(b - y) * 0.88) > 0.125);
function spot(ss, f, by, not) {   // a free place: next in line on a tarmac, anywhere on the airport, or beside a tile
  const pts = spots(ss, f, not);
  if (by) for (const [dx, dy] of [[.14, 0], [-.14, 0], [0, .16], [0, -.16], [.14, .16], [-.14, .16], [.14, -.16], [-.14, -.16]]) {
    const x = (by.x ?? 0.5) + dx, y = (by.y ?? 0.5) + dy;
    if (x > 0.08 && x < 0.92 && y > 0.08 && y < 0.88 && free(pts, x, y)) return { x, y };
  }
  if (f) for (let i = 0; i < 15; i++) { const x = 0.13 + (i % 4) * 0.24, y = 0.13 + Math.floor(i / 4) * 0.235; if (free(pts, x, y)) return { x, y }; }
  let p; for (let i = 0; i < 200; i++) { p = { x: 0.15 + Math.random() * 0.7, y: 0.15 + Math.random() * 0.6 }; if (free(pts, p.x, p.y)) break; }
  return p;
}
const ME = process.env.AIRPORT_PLANE || "";   // the plane whose turn this is (its ground crew sets it)
const park = (f, at) => (f ? { folder: f, ...at } : at);
// where the new plane `id` parks → its {folder?, x, y}; anything else that has to change goes into `patch` (sessions)
function parkNew(ss, parent, want, patch) {
  if (want === "none") return spot(ss, "");
  if (want) {
    const w = want.toLowerCase(), t = Object.keys(ss).find((k) => ss[k] && ss[k].kind === "tarmac" && (k === want || String(ss[k].title || "").toLowerCase() === w));
    if (t) return park(t, spot(ss, t));
    const f = parent ? folderOf(ss, parent) : "", nid = "tarmac-" + (w.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "new"), k = ss[nid] ? nid + "-" + Date.now().toString(36) : nid;
    patch[k] = { kind: "tarmac", title: want, ...park(f, spot(ss, f, parent && ss[parent])), createdAt: Date.now(), ...(parent ? { lead: parent } : {}) };
    return park(k, { x: 0.13, y: 0.13 });
  }
  if (!parent) return spot(ss, "");
  const own = Object.keys(ss).find((k) => ss[k] && ss[k].kind === "tarmac" && ss[k].lead === parent);
  if (own) return park(own, spot(ss, own));
  const f = folderOf(ss, parent), sibs = Object.keys(ss).filter((k) => ss[k] && !ss[k].kind && ss[k].parent === parent && folderOf(ss, k) === f);
  if (sibs.length < 2 || ss[parent].noTarmac) return park(f, spot(ss, f));   // noTarmac: its tarmac was removed by hand, so don't make another
  const k = "tarmac-" + parent;   // the third one: a tarmac of their own, beside the plane that made them
  patch[k] = { kind: "tarmac", title: ss[parent].title || parent, ...park(f, spot(ss, f, ss[parent], sibs)), lead: parent, createdAt: Date.now() };
  const at = (i) => ({ x: 0.13 + (i % 4) * 0.24, y: 0.13 + Math.floor(i / 4) * 0.235 });
  sibs.forEach((s, i) => { patch[s] = { folder: k, ...at(i) }; });
  return park(k, at(sibs.length));
}

// the address a phone should open: AIRPORT_PUBLIC_URL, else the crew's AIRPORT_SERVER (wss→https), else BASE
const PUBLIC = conf("AIRPORT_PUBLIC_URL", "") || conf("AIRPORT_SERVER", "").replace(/^ws/, "http") || BASE;

// ---- 📋 the whiteboard: s.board = markdown, s.boardBy = who changed it last ("plane" | "user"), s.boardTold = when the plane
// last saw it. Every command prints the result, so the plane always knows what's on it ----
const BOARD_HELP = `How (B="node ~/airport/tarmac.js whiteboard <your plane id>"):
  $B write <<'EOF' … EOF      the whole whiteboard, from stdin (markdown; first line "# a title"; "- [ ] …" = a box to tick)
  $B add 'text'               one more line, after the last item (starts as "- [ ]" if the whiteboard has boxes)
  $B tick 2 · $B untick 2     a box, by its number from the top or by some of its words
  $B edit 'old' 'new'         replace words that are on it once ('' removes them, and the line if nothing's left)
  $B clear                    wipe it`;
const BOARD_MAX = 6000, BOX = /^(\s*(?:[-*+]|\d+[.)]) +)\[([ xX])\](?= +\S)/, ITEM = /^\s*(?:[-*+]|\d+[.)]) +\S/;
function boardBoxes(lines) { let code = false; return lines.map((l, i) => { if (/^\s*```/.test(l)) code = !code; return !code && BOX.test(l) ? i : -1; }).filter((i) => i >= 0); }
const boardShow = (b) => { if (!b) return "(the whiteboard is empty)"; const l = b.split("\n"), x = boardBoxes(l), done = x.filter((i) => !/\[ \]/.test(BOX.exec(l[i])[0])).length;
  return "----\n" + b + "\n----" + (x.length ? `\n${done} of ${x.length} ticked` : ""); };
async function board(id, [op, ...a]) {
  const s = ((await getDoc(id)).sessions || {})[id];
  if (!s || s.kind) throw new Error("no plane " + id);
  const now = s.board || "", lines = now.split("\n"), x = boardBoxes(lines);
  const unseen = s.boardBy === "user" && (s.boardAt || 0) > (s.boardTold || 0);   // changed in the page, and the plane doesn't know yet
  const put = async (p) => { const j = await post("/update", { patch: { sessions: { [id]: p } } }); if (!j.ok) throw new Error(j.error || "the tower said no"); };
  if (!op) {
    if (unseen) await put({ boardTold: s.boardAt });
    return console.log(boardShow(now) + (s.boardAt ? `\nlast changed ${ago(s.boardAt)} ago by ${s.boardBy === "user" ? "the user" : "the plane"}` : "") + "\n\n" + BOARD_HELP);
  }
  const find = (w) => {
    const hit = /^\d+$/.test(w) ? [x[w - 1]].filter((i) => i != null) : x.filter((i) => lines[i].toLowerCase().includes(w.toLowerCase()));
    if (hit.length !== 1) throw new Error(`${hit.length ? hit.length + " boxes match" : "no box matches"} "${w}"; nothing changed. The whiteboard:\n${boardShow(now)}`);
    return hit[0];
  };
  let next;
  if (op === "write") {
    next = (a.length ? a.join(" ") : process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8")).replace(/\s+$/, "").replace(/^\s*\n/, "");
    if (!next) throw new Error("nothing to write (give it on stdin; `clear` wipes the whiteboard)");
    if (unseen) {   // don't write over a change the plane hasn't seen
      await put({ boardTold: s.boardAt });
      throw new Error(`not written: the user ${now ? "changed" : "wiped"} the whiteboard since you last saw it. This is how it is now; write again, with that in it:\n${boardShow(now)}`);
    }
  } else if (op === "add") {
    const text = a.join(" ").trim(); if (!text) throw new Error("add what?");
    const last = lines.reduce((m, l, i) => (ITEM.test(l) ? i : m), -1);
    const line = ITEM.test(text) || /^#/.test(text) ? text : (x.length ? "- [ ] " : "- ") + text;
    if (!now) next = line; else { lines.splice((last < 0 ? lines.length - 1 : last) + 1, 0, line); next = lines.join("\n"); }
  } else if (op === "tick" || op === "untick") {
    if (!a.length) throw new Error(op + " which box?");
    for (const i of (a.every((w) => /^\d+$/.test(w)) ? a : [a.join(" ")]).map(find)) lines[i] = lines[i].replace(BOX, `$1[${op === "tick" ? "x" : " "}]`);
    next = lines.join("\n");
  } else if (op === "edit") {
    const [o, n] = a, c = o ? now.split(o).length - 1 : 0;
    if (!o || n == null || a.length > 2) throw new Error("usage: whiteboard <id> edit 'old' 'new'");
    if (c !== 1) throw new Error(`"${o}" is on the whiteboard ${c} times; nothing changed. The whiteboard:\n${boardShow(now)}`);
    const at = now.indexOf(o), from = now.lastIndexOf("\n", at - 1) + 1, head = now.slice(0, at) + n, rest = now.slice(at + o.length), end = rest.indexOf("\n");
    const line = head.slice(from) + (end < 0 ? rest : rest.slice(0, end));
    next = !n && !line.replace(/^\s*([-*+]|\d+[.)])?\s*(\[[ xX]\])?/, "").trim() ? (now.slice(0, from) + (end < 0 ? "" : rest.slice(end + 1))).replace(/\n$/, "") : head + rest;
  } else if (op === "clear") next = "";
  else throw new Error(`whiteboard: what's "${op}"?\n` + BOARD_HELP);
  if (next.length > BOARD_MAX) throw new Error(`not written: ${next.length} characters is a document, not a whiteboard (at most ${BOARD_MAX}; best under 1000). Put it in a file and keep the gist here`);
  const at = Date.now();
  await put({ board: next || null, boardAt: at, boardBy: "plane", boardTold: at });
  console.log("on the whiteboard now (in view, so no need to repeat it in your reply):\n" + boardShow(next) + (next.length > 1200 ? `\n${next.length} characters: more than a phone shows without scrolling. Can it be shorter?` : ""));
}

(async () => {
  if (cmd === "whiteboard" || cmd === "board") {   // ("board": its first name)
    if (!id) return console.log(BOARD_HELP);
    return board(id, rest);
  }
  if (cmd === "pair") {
    const j = await post("/pair/new", { name: [id, ...rest].join(" ") || undefined });
    if (!j.ok) throw new Error(j.error || "the tower said no (old tower? bad pass?)");
    const url = PUBLIC.replace(/\/+$/, "") + "/#pair=" + j.url.split("#pair=")[1];
    const qr = require("./vendor/qrcode.js")(0, "L"); qr.addData(url); qr.make();
    const n = qr.getModuleCount(), on = (r, c) => r >= 0 && r < n && c >= 0 && c < n && qr.isDark(r, c);
    let out = ""; // two QR rows per text line (▀ ▄ █), dark-on-light with a 2-module quiet zone
    for (let r = -2; r < n + 2; r += 2) {
      out += "\x1b[30;47m";
      for (let c = -2; c < n + 2; c++) out += on(r, c) ? (on(r + 1, c) ? "█" : "▀") : (on(r + 1, c) ? "▄" : " ");
      out += "\x1b[0m\n";
    }
    console.log(out + "\nscan it, or open on the new device (works once, for 5 minutes):\n" + url);
    return;
  }
  if (cmd === "devices") {
    if (id === "revoke") { const j = await post("/devices/revoke", { id: rest[0] }); console.log(j.ok ? "revoked" : j.error); return; }
    const j = await post("/devices", {});
    if (!j.ok) throw new Error(j.error || "the tower said no");
    for (const d of j.devices) console.log(`${d.id}  ${d.name.padEnd(24)}  seen ${ago(d.lastSeen)} ago  ${d.ip}`);
    if (!j.devices.length) console.log("(no paired devices yet)");
    return;
  }
  if (cmd === "ls") {
    const d = await getDoc();
    const rows = Object.entries(d.sessions || {}).filter(([, s]) => s && !s.kind)
      .sort(([, a], [, b]) => (b.lastRunEndedAt || b.createdAt || 0) - (a.lastRunEndedAt || a.createdAt || 0));
    for (const [k, s] of Object.entries(d.sessions || {}).filter(([, s]) => s && s.kind === "ember")) {
      const e = s.em || {}, st = e.conn && e.conn !== "connecting" ? "unreachable (" + e.conn + ")" : e.stalled ? "stalled" : e.status || "connecting";
      console.log(`${s.emoji || e.emoji || "🔥"} ${k} — ember "${s.title || e.title || k}" · ${st}${e.total ? " · " + (e.done || 0) + "/" + e.total : ""}${e.msg ? " · " + one(e.msg, 80) : ""}${e.usd != null ? " · $" + Number(e.usd).toFixed(2) : ""} · tells → ${s.owner || "(the ember's owner)"}`);
    }
    for (const [k, s] of rows) {
      const bs = boxes(s), lastAi = [...bs].reverse().find((b) => b.role === "ai");
      const pend = (() => { let n = 0; for (let i = bs.length - 1; i >= 0 && bs[i].role === "user" && !bs[i].synced; i--) n++; return n; })();
      const flags = [s.running ? "✈ FLYING " + ago(s.startedAt) : "", s.wakeEvery ? "⏰" + s.wakeEvery + "m" : "",
        s.pumpText ? "⛽" : "", pend ? "pending:" + pend : "", s.wakeWait || s.queueWait || ""].filter(Boolean).join(" ");
      const online = (d.hosts || {})[s.host]?.online ? "" : " (offline)";
      console.log(`${s.emoji || "·"} ${k} — "${s.title || k}" · ${s.host}${online} · ${s.model || "?"} · landed ${ago(s.lastRunEndedAt)} ago · turns ${s.turns || 0} · $${(s.costTotal || 0).toFixed(2)}${folderOf(d.sessions, k) ? " · on ▦ " + d.sessions[folderOf(d.sessions, k)].title : ""} ${flags}`);
      console.log(`    cwd ${s.cwd || "?"}`);
      if (lastAi) console.log(`    last: ${one(lastAi.text, 220)}`);
    }
  } else if (cmd === "recent") {
    const d = await getDoc("-");
    for (const e of (d.recent || []).slice(0, Number(id) || 8))
      console.log(`${new Date(e.ts).toISOString().slice(0, 16).replace("T", " ")}Z · ${e.id}${e.gone ? " (removed)" : ""} · "${e.title || e.id}"\n    prompt: ${e.text}\n    reply:  ${e.reply || "(none yet)"}`);
  } else if (cmd === "show") {
    const s = (await getDoc(id)).sessions[id]; if (!s) throw new Error("no plane " + id);
    const n = Number(rest[0]) || 6;
    const { messages, systemPrompt, ...p } = s;
    console.log(JSON.stringify({ ...p, systemPrompt: one(systemPrompt, 300) }));
    for (const b of boxes(s).filter((b) => b.role === "user" || b.role === "ai").slice(-n))
      console.log(`\n--- ${b.role}${b.synced ? "" : " (pending)"} · ${new Date(b.ts).toISOString().slice(0, 16)}Z\n${String(b.text || "").slice(0, 4000)}`);
  } else if (cmd === "say") {
    console.log(JSON.stringify(await post("/run", { id, text: rest.join(" ") })));
  } else if (cmd === "wake") {
    console.log(JSON.stringify(await post("/wake", { id })));
  } else if (cmd === "new") {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id || "")) throw new Error("id: lowercase letters, digits, dashes");
    const d = await getDoc(); if (d.sessions[id]) throw new Error("plane exists: " + id);
    const f = flags(rest);
    const cwd = f.cwd || path.join(os.homedir(), "airport-sessions", id);
    fs.mkdirSync(cwd, { recursive: true });
    const p = { title: f.title || id, emoji: f.emoji || "🛩", host: f.host || Object.keys(d.hosts || {}).find((h) => d.hosts[h].online && !d.hosts[h].byHand) || "", cwd, model: f.model || "claude-opus-5-5",
      createdAt: Date.now(), state: "ready",
      useMemory: false, useSkills: false, dirty: false, turns: 0, messages: {}, createdBy: "tarmac" };
    if (f.sys) { p.systemPrompt = fs.readFileSync(f.sys, "utf8"); p.systemMode = "append"; }
    if (f.wake) p.wakeEvery = Number(f.wake);
    if (f.pump) p.pumpText = f.pump;
    const parent = d.sessions[ME] && !d.sessions[ME].kind ? ME : "", more = {};
    if (parent) p.parent = parent;
    Object.assign(p, parkNew(d.sessions, parent, f.folder, more));
    console.log("update", JSON.stringify(await post("/update", { patch: { sessions: { ...more, [id]: p } } })));
    if (f.text) console.log("run", JSON.stringify(await post("/run", { id, text: f.text })));
  } else if (cmd === "set") {
    const p = {};
    for (const kv of rest) { const i = kv.indexOf("="); const k = kv.slice(0, i), v = kv.slice(i + 1);
      p[k] = v === "null" ? null : v === "true" ? true : v === "false" ? false : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v; }
    console.log(JSON.stringify(await post("/update", { patch: { sessions: { [id]: p } } })));
  } else if (cmd === "queue") {
    console.log(JSON.stringify(await post("/queue", { id, text: rest.join(" ") })));
  } else if (cmd === "ember") {
    if (["stop", "pause", "resume"].includes(rest[0])) { console.log(JSON.stringify(await post("/ember", { id, action: rest[0] }))); return; }
    const url = rest[0];
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id || "")) throw new Error("tile id: lowercase letters, digits, dashes");
    if (!/^https:\/\/\S+$/.test(url || "")) throw new Error("usage: ember <tile> <https url> [--owner PLANE] | ember <tile> stop|pause|resume");
    const d = await getDoc();
    if (!(d.towerFeatures || {}).ember) throw new Error("this tower doesn't know embers yet (restart it)");
    if (d.sessions[id]) throw new Error("tile exists: " + id);
    const f = flags(rest.slice(1));
    if (f.owner && !(d.sessions[f.owner] && !d.sessions[f.owner].kind)) throw new Error("no plane " + f.owner);
    const p = { kind: "ember", url, emTold: Date.now(), createdAt: Date.now(), createdBy: "tarmac" };
    if (f.owner) p.owner = f.owner;
    const near = f.owner || ME, on = near && d.sessions[near] ? folderOf(d.sessions, near) : "";   // on its plane's tarmac
    Object.assign(p, park(on, spot(d.sessions, on)));
    if (f.title) p.title = f.title;
    if (f.emoji) p.emoji = f.emoji;
    console.log("update", JSON.stringify(await post("/update", { patch: { sessions: { [id]: p } } })));
  } else if (cmd === "usage") {
    const d = await getDoc();
    for (const [k, u] of Object.entries(d.usage || {}))
      console.log(`account ${k}: 5h ${u.five == null ? (u.err ? "?" : "none") : Math.round(u.five * 100) + "%"} · 7d ${u.seven == null ? "?" : Math.round(u.seven * 100) + "%"} · checked ${ago(u.at)} ago${u.err ? " · " + u.err : ""}`);
    let c = null; try { c = JSON.parse(d.codexUsage || "null"); } catch (_) {}
    if (c && c.windows) console.log(`gpt (OpenAI${c.plan ? ", " + c.plan : ""}): ${c.windows.map((w) => (w.min <= 300 ? "5h" : w.min >= 10080 ? "7d" : Math.round(w.min / 60) + "h") + " " + Math.round(w.used) + "%").join(" · ")} · as of the last codex run, ${ago(c.at)} ago`);
  } else {
    console.log(fs.readFileSync(__filename, "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 27).join("\n"));
  }
})().catch((e) => { console.error("tarmac: " + e.message); process.exit(2); });
