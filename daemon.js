#!/usr/bin/env node
// airport ground crew — the turn runner. One file, ANY machine. Bare-bones by
// design: dial OUT to the tower (no inbound port needed — laptops behind NAT
// work), auth, then execute self-contained commands:
//
//   ← {type:"run", session, prompt, history:[{role,text}…], meta:{cwd,model,
//        systemPrompt,systemMode,tools,claudeSessionId,sidHost,dirty}}
//        resume claudeSessionId when clean AND sidHost is this machine;
//        else SYNTHESIZE a transcript from history (see SYNTHETIC.md) — that's
//        also how a session MOVES between machines: one cold rebuild, then
//        cache-hot here.
//   ← {type:"interrupt", session}          SIGTERM the run's process group
//   ← {type:"run-done-ack", turn}          the tower has the turn's run-done: its folder goes
//   ← {type:"hello", acks}                 resend any run-done it hasn't acked
//   ← {type:"fs", reqId, session, cwd, op:list|read|write, rel, text, ifAbsent}
//   ← {type:"ctxtrim", reqId, session, op:plan|apply|undo, …}   ✂ auto-trim (ctxtrim.js)
//   → {type:"addbox"|"run-done"|"fs-res", …}   (a turn's boxes carry {turn, n}; its run-done carries turn,
//        plus the run's rid + boxKeys from the run command)
//   → {type:"run-busy", session, rid, flyingRid, flyingBoxKeys, flyingSince}   asked to fly a plane still flying here
//
// Turns run DETACHED under runner.js and write to <state>/turns/<turn id>/, so restarting this crew
// mid-turn is safe: the next crew picks them up (see "running turns" below).
//
// Config (env, or KEY=VALUE lines in <state>/.env):
//   AIRPORT_SERVER         tower URL, e.g. wss://tower.example:7800 (or ws:// / http://)
//   AIRPORT_HOST_NAME      this machine's name (default: short hostname)
//   AIRPORT_PASS           tower passphrase (omit if the tower runs open)
//   AIRPORT_STATE_DIR      default ~/.airport
//   AIRPORT_CLAUDE_BIN     default "claude"
//   AIRPORT_DEFAULT_MODEL  default "claude-fable-5"
//   AIRPORT_SESS_ROOT      where remapped session cwds live (default ~/airport-sessions)
//   AIRPORT_ROOTS          extra cwd whitelist, colon-separated (e.g. ~/code:~/src)
//   AIRPORT_MAX_TURNS      concurrent turn cap (default 2)
//   AIRPORT_CODEX_BIN      codex CLI for gpt-* planes (default /opt/homebrew/bin/codex or
//                          /usr/local/bin/codex if present, else "codex" on PATH)
//
// gpt-* models (🪐 gpt-6.3-astra, ☀ gpt-6.2-sol, …) fly on the codex CLI instead of
// claude, on this machine's ChatGPT login (~/.codex/auth.json): see runCodex().
//
// Auth to claude: up to two subscription oauth tokens in <state>/.env
// (CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN_2) with STICKY FAILOVER on
// allowance/auth errors — a failed turn that smells like "out of credit" flips
// accounts, retries once, and the winner sticks (see README). No tokens = this
// machine's ambient claude login.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");

const STATE_DIR = process.env.AIRPORT_STATE_DIR || path.join(os.homedir(), ".airport");
fs.mkdirSync(STATE_DIR, { recursive: true });

// ---------- env (<state>/.env supplies defaults; real env wins) ----------
let envText = "";
try {
  envText = fs.readFileSync(path.join(STATE_DIR, ".env"), "utf8");
  for (const m of envText.matchAll(/^([A-Z0-9_]+)\s*=\s*(\S+)/gm))
    if (process.env[m[1]] == null) process.env[m[1]] = m[2];
} catch (_) {}

const HOST_NAME = (process.env.AIRPORT_HOST_NAME || os.hostname().split(".")[0])
  .toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "ground";
const SERVER = (process.env.AIRPORT_SERVER || "ws://localhost:7800")
  .replace(/^http/, "ws").replace(/\/+$/, "");
const PASS = process.env.AIRPORT_PASS || null;
const CLAUDE_BIN = process.env.AIRPORT_CLAUDE_BIN || "claude";
// launchd's PATH lacks homebrew: try the usual install spots before PATH
const CODEX_BIN = process.env.AIRPORT_CODEX_BIN ||
  ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"].find((p) => fs.existsSync(p)) || "codex";
const DEFAULT_MODEL = process.env.AIRPORT_DEFAULT_MODEL || "claude-fable-5";
const DEFAULT_TOOLS = "Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,TodoWrite";
const TURN_TIMEOUT_MS = Number(process.env.AIRPORT_TURN_TIMEOUT_MS || 0); // 0 = no limit (◼ stop is the brake)
const MAX_CONCURRENT_TURNS = Number(process.env.AIRPORT_MAX_TURNS || 2);

const expandHome = (p) => (p && p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);
const SESS_ROOT = expandHome(process.env.AIRPORT_SESS_ROOT || "~/airport-sessions");
// AIRPORT_ROOTS=/ whitelists the whole filesystem (the whitelist machinery stays)
const WHITELIST = [SESS_ROOT].concat(
  (process.env.AIRPORT_ROOTS || "").split(":").filter(Boolean).map(expandHome)
    .map((r) => (r.length > 1 ? r.replace(/\/+$/, "") : r)));

// subscription tokens (up to two accounts; sticky failover)
const TOKENS = [];
for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_2"]) {
  const m = new RegExp("^" + key + "\\s*=\\s*(\\S+)", "m").exec(envText);
  if (m) TOKENS.push(m[1]);
  else if (process.env[key]) TOKENS.push(process.env[key]);
}
const TOKEN_STATE = path.join(STATE_DIR, "token-state.json");
let tokenIdx = 0;
try { tokenIdx = Math.min(JSON.parse(fs.readFileSync(TOKEN_STATE, "utf8")).idx || 0, Math.max(TOKENS.length - 1, 0)); } catch (_) {}
function saveTokenIdx() { try { fs.writeFileSync(TOKEN_STATE, JSON.stringify({ idx: tokenIdx }) + "\n"); } catch (_) {} }
// the limit failure shape (live-verified): exit 0, subtype "success", but is_error
// with result text like "You've reached your … limit" — so detection keys on a
// FAILED turn plus this deliberately broad regex.
// ---- per-turn cost ----
// On --resume the CLI's result.total_cost_usd, modelUsage and duration_api_ms are
// CUMULATIVE over the whole transcript (verified 2.1.302), and subtracting the last
// total breaks after trims/rebuilds. result.usage IS per-invocation (summed over all
// of the turn's API calls — matches the CLI's own delta to 7 decimals), so the turn
// costs usage × price. Table = the CLI's model catalog (pricing_tiers, 2.1.302; fable-5-2 from 2.1.322; opus/sonnet-5-6 from
// platform.claude.com/docs/en/about-claude/pricing, Dec-24: same as 5.5),
// $/Mtok; same formula as the CLI (1h vs 5m writes from usage.cache_creation,
// long_prompt tier, ×1.1 for inference_geo "us"). Unknown model → cost null.
const PRICE_TIERS = {
  tier_2_10:                  { input: 2,   output: 10,  w5: 2.5,   w1: 4,   read: 0.2 },
  tier_2_10_cache_read_0_10:  { input: 2,   output: 10,  w5: 2.5,   w1: 4,   read: 0.1 },
  tier_3_15:                  { input: 3,   output: 15,  w5: 3.75,  w1: 6,   read: 0.3 },
  tier_5_25:                  { input: 5,   output: 25,  w5: 6.25,  w1: 10,  read: 0.5 },
  tier_15_75:                 { input: 15,  output: 75,  w5: 18.75, w1: 30,  read: 1.5 },
  tier_10_50:                 { input: 10,  output: 50,  w5: 12.5,  w1: 20,  read: 1 },
  tier_10_50_cache_read_0_25: { input: 10,  output: 50,  w5: 12.5,  w1: 20,  read: 0.25 },
  tier_4_20_cache_read_0_20:  { input: 4,   output: 20,  w5: 5,     w1: 8,   read: 0.2 },
  tier_8_40_cache_read_0_20:  { input: 8,   output: 40,  w5: 10,    w1: 16,  read: 0.2 },
  haiku_35:                   { input: 0.8, output: 4,   w5: 1,     w1: 1.6, read: 0.08 },
  haiku_45:                   { input: 1,   output: 5,   w5: 1.25,  w1: 2,   read: 0.1 },
  haiku_55:                   { input: 0.1, output: 0.5, w5: 0.125, w1: 0.2, read: 0.01,
    long: { above: 1e5, input: 0.5, output: 2.5, w5: 0.625, w1: 1, read: 0.05 } },
};
const MODEL_TIER = {
  "claude-3-5-haiku": "haiku_35", "claude-haiku-4-5": "haiku_45", "claude-haiku-5-5": "haiku_55",
  "claude-3-5-sonnet": "tier_3_15", "claude-3-7-sonnet": "tier_3_15", "claude-sonnet-4-0": "tier_3_15", "claude-sonnet-4": "tier_3_15",
  "claude-sonnet-4-5": "tier_3_15", "claude-sonnet-4-6": "tier_3_15", "claude-sonnet-5": "tier_2_10", "claude-sonnet-5-5": "tier_2_10_cache_read_0_10", "claude-sonnet-5-6": "tier_2_10_cache_read_0_10",
  "claude-opus-4-0": "tier_15_75", "claude-opus-4": "tier_15_75", "claude-opus-4-1": "tier_15_75", "claude-opus-4-5": "tier_5_25",
  "claude-opus-4-6": "tier_5_25", "claude-opus-4-7": "tier_5_25", "claude-opus-4-8": "tier_5_25", "claude-opus-5": "tier_5_25",
  "claude-opus-5-5": "tier_4_20_cache_read_0_20", "claude-opus-5-6": "tier_4_20_cache_read_0_20", "claude-fable-5": "tier_10_50", "claude-fable-5-1": "tier_10_50_cache_read_0_25", "claude-fable-5-2": "tier_8_40_cache_read_0_20",
  "claude-mythos-5": "tier_10_50", "claude-mythos-5-1": "tier_10_50_cache_read_0_25",
};
function priceFor(model) {
  const m = String(model || "").toLowerCase().replace(/\[.*\]$/, "").replace(/-\d{8}$/, ""); // drop [1m] / -YYYYMMDD
  return PRICE_TIERS[MODEL_TIER[m]] || null;
}
function turnCost(model, u) {
  const p0 = priceFor(model);
  if (!p0 || !u) return null;
  const cw = u.cache_creation_input_tokens || 0, cr = u.cache_read_input_tokens || 0, inp = u.input_tokens || 0;
  const p = p0.long && inp + cr + cw > p0.long.above ? p0.long : p0;
  const h = Math.min((u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0, cw);
  const c = (inp * p.input + (u.output_tokens || 0) * p.output + cr * p.read + h * p.w1 + (cw - h) * p.w5) / 1e6;
  return c * (u.inference_geo === "us" ? 1.1 : 1) + ((u.server_tool_use && u.server_tool_use.web_search_requests) || 0) * 0.01;
}

const LIMIT_RE = /limit|allowance|quota|exceed|credit|unauthorized|invalid.*(key|token)|revoked|401|403|429/i;

let CLAUDE_VERSION = "2.1.207";
execFile(CLAUDE_BIN, ["--version"], (e, out) => { if (!e && out) CLAUDE_VERSION = out.trim().split(/\s/)[0]; });
let CODEX_VERSION = null; // null = no codex CLI here: gpt-* turns fail with a clear box
execFile(CODEX_BIN, ["--version"], (e, out) => { if (!e && out) CODEX_VERSION = out.trim().split(/\s/).pop(); });

function log(msg) {
  console.log(`[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${msg}`);
}

const uuid = () => require("crypto").randomUUID();
const encodeCwd = (p) => p.replace(/[\/._]/g, "-");
function inWhitelist(abs) {
  return WHITELIST.some((root) => root === path.sep || abs === root || abs.startsWith(root + path.sep));
}

// ---------- transcript synthesis (see SYNTHETIC.md — CC-internal format) ----------
function synthTranscript(cwd, modelId, history) {
  const sid = uuid();
  const dir = path.join(os.homedir(), ".claude", "projects", encodeCwd(cwd));
  fs.mkdirSync(dir, { recursive: true });
  // merge consecutive same-role text; tool boxes are display-only artifacts of past runs
  const turns = [];
  for (const b of history) {
    if (b.role !== "user" && b.role !== "ai") continue;
    const role = b.role === "ai" ? "assistant" : "user";
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].text += "\n\n" + (b.text || "");
    else turns.push({ role, text: b.text || "" });
  }
  const lines = [];
  let parent = null;
  let ts = Date.now() - turns.length * 2000;
  for (const t of turns) {
    const u = uuid();
    const base = {
      parentUuid: parent, isSidechain: false, userType: "external",
      cwd, sessionId: sid, version: CLAUDE_VERSION, gitBranch: "",
      timestamp: new Date((ts += 2000)).toISOString(), uuid: u,
    };
    if (t.role === "user") {
      lines.push(JSON.stringify({ ...base, type: "user", message: { role: "user", content: t.text } }));
    } else {
      lines.push(JSON.stringify({
        ...base, type: "assistant", requestId: "req_synth_" + u.slice(0, 8),
        message: {
          id: "msg_synth_" + u.slice(0, 8), type: "message", role: "assistant", model: modelId,
          content: [{ type: "text", text: t.text }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      }));
    }
    parent = u;
  }
  fs.writeFileSync(path.join(dir, sid + ".jsonl"), lines.join("\n") + "\n");
  return sid;
}

// ---------- tail trim: cut zapped trailing turns off the REAL transcript ----------
// The warm path for ⇥ detour zaps (and any turn-aligned tail delete): the cut
// lands right before the prompt record of the first zapped turn, so the
// surviving file is a byte-prefix of what earlier turns already cached — the
// resume re-reads the warm prefix AND the remaining history keeps its real
// tool traffic + thinking (no text-only rebuild). Any doubt → throw → the
// caller falls back to full synthesis, which is always safe.
function trimTranscript(cwd, sid, text) {
  const file = path.join(os.homedir(), ".claude", "projects", encodeCwd(cwd), sid + ".jsonl");
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  const want = String(text).trim();
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    let r; try { r = JSON.parse(lines[i]); } catch (_) { continue; }
    if (r.type !== "user" || r.isSidechain || r.isMeta || !r.message || r.message.role !== "user") continue;
    const c = r.message.content;  // turn prompts are strings (tool results are block arrays)
    const t = typeof c === "string" ? c
      : Array.isArray(c) && c.length === 1 && c[0].type === "text" ? c[0].text : null;
    if (t != null && t.trim() === want) hits.push(i);
  }
  if (hits.length !== 1) throw new Error(hits.length ? "prompt text ambiguous" : "prompt not found");
  let cut = hits[0];
  while (cut > 0) {  // metadata riding with the zapped turn (queue-operation, last-prompt, …)
    let r; try { r = JSON.parse(lines[cut - 1]); } catch (_) { break; }
    if (r.type === "user" || r.type === "assistant") break;
    cut--;
  }
  if (!cut) throw new Error("cut would empty the transcript");
  fs.writeFileSync(file, lines.slice(0, cut).join("\n") + "\n");
  return lines.length - cut;
}

// ---------- ✂ auto-trim: shrink the REAL transcript by a fraction (see ctxtrim.js) ----------
//   ← {type:"ctxtrim", reqId, session, op:"plan"|"apply"|"undo", cwd, sid, ctx, model, frac, undo:{backup,size,mtimeMs}}
//   → {type:"ctxtrim-res", reqId, session, op, ok, error?, …}
// apply keeps the original next to the file as <sid>.jsonl.pretrim-<stamp> (the
// CLI only reads *.jsonl), writes the trimmed copy atomically under the SAME
// name, and keeps the newest 3 backups per session. undo renames the backup
// back — only while the file is exactly what the trim wrote.
const ctxtrim = require("./ctxtrim.js");
function ctxTrimOp(m) {
  const res = { type: "ctxtrim-res", reqId: m.reqId, session: m.session, op: m.op, ok: true };
  try {
    if (procs.has(m.session)) throw new Error("the plane is flying");
    if (!/^[0-9a-f-]{36}$/i.test(String(m.sid || ""))) throw new Error("no transcript to trim yet");
    const dir = path.join(os.homedir(), ".claude", "projects", encodeCwd(effectiveCwd(m.session, m.cwd).cwd));
    const file = path.join(dir, m.sid + ".jsonl");
    if (!fs.existsSync(file)) throw new Error("transcript not found on " + HOST_NAME);
    const p = priceFor(m.model);
    if (m.op === "plan") {
      const A = ctxtrim.analyse(fs.readFileSync(file, "utf8"), Number(m.ctx) || 0, [0.1, 0.25, 0.5]);
      Object.assign(res, A.summary, { price: p ? { w1: p.w1, read: p.read } : null });
    } else if (m.op === "apply") {
      const frac = Number(m.frac);
      if (!(frac > 0 && frac < 0.95)) throw new Error("bad fraction");
      const st0 = fs.statSync(file);
      if (Date.now() - st0.mtimeMs < 5000) throw new Error("the transcript changed seconds ago — is it in use elsewhere?");
      const text = fs.readFileSync(file, "utf8");
      const A = ctxtrim.analyse(text, Number(m.ctx) || 0, [frac]), pl = A.plans[frac];
      if (!pl.p.edits.length) throw new Error("nothing old enough to trim (the last two turns are protected)");
      const now = new Date(), pad = (n) => String(n).padStart(2, "0");
      const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const R = ctxtrim.apply(A.P, pl.p.edits, day);
      const backup = `${m.sid}.jsonl.pretrim-${day.replace(/-/g, "")}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      fs.copyFileSync(file, path.join(dir, backup));
      const tmp = file + ".trim-tmp";
      fs.writeFileSync(tmp, R.text, { mode: st0.mode & 0o777 });
      if (fs.statSync(file).mtimeMs !== st0.mtimeMs) { fs.unlinkSync(tmp); fs.unlinkSync(path.join(dir, backup)); throw new Error("the transcript changed while trimming — try again"); }
      fs.renameSync(tmp, file);
      const st = fs.statSync(file);
      const olds = fs.readdirSync(dir).filter((n) => n.startsWith(m.sid + ".jsonl.pretrim-")).sort();
      for (const n of olds.slice(0, -3)) { try { fs.unlinkSync(path.join(dir, n)); } catch (_) {} }
      Object.assign(res, pl.view, { before: A.cal.tokens, marks: R.marks, dropped: R.dropped, backup, size: st.size, mtimeMs: st.mtimeMs,
        bytes: [text.length, R.text.length], price: p ? { w1: p.w1, read: p.read } : null });
      log(`✂ auto-trim (${m.session}) ${m.sid}: −${Math.round(frac * 100)}% → cut ~${pl.view.cut} tok (${JSON.stringify(pl.view.counts)}), backup ${backup}`);
    } else if (m.op === "undo") {
      const u = m.undo || {};
      if (!String(u.backup || "").startsWith(m.sid + ".jsonl.pretrim-") || /[\/\\]/.test(u.backup)) throw new Error("no trim to undo");
      const bk = path.join(dir, u.backup);
      if (!fs.existsSync(bk)) throw new Error("the backup is gone");
      const st = fs.statSync(file);
      if (st.size !== u.size || Math.abs(st.mtimeMs - u.mtimeMs) > 1) throw new Error("the transcript changed since the trim — undo would lose that");
      fs.renameSync(bk, file);
      log(`✂ auto-trim undone (${m.session}) ${m.sid}: restored ${u.backup}`);
    } else throw new Error("unknown op");
  } catch (e) { res.ok = false; res.error = e.message; log(`✂ auto-trim ${m.op} (${m.session}) refused: ${e.message}`); }
  towerSend(res);
}

// ---------- running turns: detached, so a crew restart doesn't touch them ----------
// Each turn runs under runner.js, started detached (its own session + process group), which writes
// the CLI's stdout to <state>/turns/<turn id>/out.jsonl and its exit to exit.json. The crew TAILS
// that file and turns each event into boxes, as it once did from a pipe. meta.json holds what the
// crew needs to finish the turn (session, kind, ctx: the run's command and settings), so a NEW crew
// can pick it up: on start it scans the folder, re-reads each turn from byte 0 (the handlers rebuild
// their state; every box carries {turn, n}, and the tower drops the n's it already has) and either
// keeps tailing (still flying) or finishes it (it landed while no crew was up). run-done carries the
// turn id too: the tower ignores a repeat, acks it, and the ack deletes the folder.
const TURNS_DIR = path.join(STATE_DIR, "turns");
fs.mkdirSync(TURNS_DIR, { recursive: true, mode: 0o700 }); // prompts + output: private
const RUNNER = path.join(__dirname, "runner.js");
const procs = new Map();   // session id -> live turn {tid, id, dir, meta, pid, …}
const unacked = new Map(); // turn id -> run-done message the tower hasn't acked yet
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };
function writeJson(f, o) { fs.writeFileSync(f + ".tmp", JSON.stringify(o)); fs.renameSync(f + ".tmp", f); }
const TID_RE = /^[0-9a-z]+-[0-9a-f]{8}$/;
function rmTurn(tid) { if (TID_RE.test(String(tid || ""))) { try { fs.rmSync(path.join(TURNS_DIR, tid), { recursive: true, force: true }); } catch (_) {} } }

// start a turn: spawn.json + meta.json first, then the runner; a failover retry names the failed
// attempt as `prev`, which goes once the new one is on disk (a crew that dies in between finds both,
// and the scan drops any turn another one names as prev)
function launchTurn(id, kind, ctx, sp, env, stdinText, prev) {
  const tid = Date.now().toString(36) + "-" + require("crypto").randomBytes(4).toString("hex");
  const dir = path.join(TURNS_DIR, tid);
  fs.mkdirSync(dir);
  writeJson(path.join(dir, "spawn.json"), sp);
  if (stdinText != null) fs.writeFileSync(path.join(dir, "stdin.txt"), stdinText);
  const meta = { session: id, kind, ctx, start: Date.now(), prev: prev || null };
  writeJson(path.join(dir, "meta.json"), meta);
  const r = spawn(process.execPath, [RUNNER, dir], { cwd: sp.cwd, env, detached: true, stdio: "ignore" });
  r.on("error", () => {});
  r.unref();
  if (!r.pid) { rmTurn(tid); throw new Error("turn runner didn't start"); }
  meta.pid = r.pid;
  writeJson(path.join(dir, "meta.json"), meta);
  if (prev) rmTurn(prev);
  return attachTurn(tid, meta);
}

function attachTurn(tid, meta) {
  const dir = path.join(TURNS_DIR, tid);
  const t = { tid, id: meta.session, dir, meta, pid: meta.pid || null, fd: null, off: 0, rest: "", n: 0, ticks: 0,
    dec: new (require("string_decoder").StringDecoder)("utf8") };
  // boxes from the turn's own output: numbered, so a replay after a crew restart can't duplicate them
  t.box = (role, text, extra) => towerSend({ type: "addbox", session: t.id, role, text, extra: extra || {}, turn: tid, n: ++t.n });
  t.done = (extra) => {
    const msg = Object.assign({ type: "run-done", session: t.id, turn: tid }, meta.ctx.ref || {}, extra);
    unacked.set(tid, msg);
    towerSend(msg);
  };
  t.h = (meta.kind === "codex" ? codexTurn : claudeTurn)(t);
  procs.set(t.id, t);
  const left = TURN_TIMEOUT_MS > 0 ? Math.max(0, meta.start + TURN_TIMEOUT_MS - Date.now()) : 0;
  t.killer = TURN_TIMEOUT_MS > 0
    ? setTimeout(() => { log(`turn timeout (${t.id})`); if (t.pid) { try { process.kill(-t.pid, "SIGTERM"); } catch (_) {} } }, left)
    : null;
  t.timer = setInterval(() => tickTurn(t), 250);
  tickTurn(t);
  return t;
}

// read what's new in out.jsonl; whole lines go to the handler (final: the unterminated tail too)
function readTurn(t, final) {
  if (t.fd == null) { try { t.fd = fs.openSync(path.join(t.dir, "out.jsonl"), "r"); } catch (_) { return; } }
  const size = fs.fstatSync(t.fd).size;
  if (size <= t.off && !final) return;
  const buf = Buffer.alloc(Math.min(Math.max(size - t.off, 1), 1 << 20));
  let got;
  while ((got = fs.readSync(t.fd, buf, 0, buf.length, t.off)) > 0) {
    t.off += got;
    t.rest += t.dec.write(buf.subarray(0, got));
    let nl;
    while ((nl = t.rest.indexOf("\n")) >= 0) {
      const line = t.rest.slice(0, nl); t.rest = t.rest.slice(nl + 1);
      let ev; try { ev = JSON.parse(line); } catch (_) { continue; }
      t.h.line(ev);
    }
  }
  if (final && t.rest.trim()) { let ev; try { ev = JSON.parse(t.rest); } catch (_) {} t.rest = ""; if (ev) t.h.line(ev); }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
function pidIs(pid, needle) { // pid alive AND still the process we think (pids get reused)
  if (!pid || !pidAlive(pid)) return false;
  try { return require("child_process").execFileSync("ps", ["-o", "command=", "-p", String(pid)], { timeout: 5000 }).toString().includes(needle); }
  catch (_) { return false; }
}
// the runner, or (if something killed the runner alone) the CLI it started, is still going
function turnAlive(t) {
  if (!t.pid) { const p = readJson(path.join(t.dir, "pids.json")); if (p) t.pid = p.runner; }
  if (!t.pid) return Date.now() - t.meta.start < 30_000; // the runner's pid isn't on disk yet
  if (pidIs(t.pid, t.dir)) return true;
  const p = readJson(path.join(t.dir, "pids.json")), sp = readJson(path.join(t.dir, "spawn.json"));
  return !!(p && sp && pidIs(p.child, path.basename(sp.bin)));
}

function tickTurn(t) {
  if (procs.get(t.id) !== t) return;
  try { readTurn(t, false); } catch (e) { log(`turn ${t.tid} read: ${e.message}`); }
  let x = readJson(path.join(t.dir, "exit.json"));
  if (!x && ++t.ticks % 20 === 1 && !turnAlive(t)) // every ~5 s: a runner that died without exit.json
    x = readJson(path.join(t.dir, "exit.json")) || { code: null, signal: null, lost: true, at: Date.now() };
  if (!x) return;
  try { readTurn(t, true); } catch (_) {}
  clearInterval(t.timer); clearTimeout(t.killer);
  try { if (t.fd != null) fs.closeSync(t.fd); } catch (_) {}
  procs.delete(t.id);
  let stderr = "";
  try { stderr = fs.readFileSync(path.join(t.dir, "err.log"), "utf8").slice(-4000); } catch (_) {}
  t.stopped = fs.existsSync(path.join(t.dir, "stopped"));
  t.h.exit(x, stderr);
}
const exitText = (x) => x.lost ? "turn runner lost" : x.signal ? "killed by " + x.signal : "exited " + x.code;

// crew start: pick up every turn a previous crew left (flying → reattach; landed → finish now)
function scanTurns() {
  let names = [];
  try { names = fs.readdirSync(TURNS_DIR).filter((n) => TID_RE.test(n)).sort(); } catch (_) {}
  const metas = new Map();
  for (const n of names) {
    const m = readJson(path.join(TURNS_DIR, n, "meta.json"));
    if (m && m.session) metas.set(n, m);
    else { let age = 0; try { age = Date.now() - fs.statSync(path.join(TURNS_DIR, n)).mtimeMs; } catch (_) {} if (age > 3600e3) rmTurn(n); }
  }
  for (const m of [...metas.values()]) if (m.prev && metas.has(m.prev)) { rmTurn(m.prev); metas.delete(m.prev); } // a retried attempt
  let flying = 0, landed = 0;
  for (const [tid, m] of metas) {
    if (procs.has(m.session)) { log(`turn ${tid} (${m.session}): another turn of this plane is live — dropped`); rmTurn(tid); continue; }
    const t = attachTurn(tid, m);
    if (procs.get(m.session) === t) flying++; else landed++;
  }
  if (flying || landed) log(`turns picked up from the last crew: ${flying} still flying, ${landed} landed meanwhile`);
}

// disk cap: acked turns are deleted at once; this catches the rest (an old tower that doesn't ack,
// a lost ack): landed turns after a day, and the oldest landed ones while the folder is over 1 GB
function pruneTurns() {
  const done = [];
  let total = 0;
  for (const n of (() => { try { return fs.readdirSync(TURNS_DIR); } catch (_) { return []; } })()) {
    if (!TID_RE.test(n)) continue;
    const dir = path.join(TURNS_DIR, n);
    let size = 0; for (const f of ["out.jsonl", "err.log", "meta.json", "stdin.txt"]) { try { size += fs.statSync(path.join(dir, f)).size; } catch (_) {} }
    total += size;
    let st = null; try { st = fs.statSync(path.join(dir, "exit.json")); } catch (_) {}
    if (st && ![...procs.values()].some((t) => t.tid === n)) done.push({ n, size, at: st.mtimeMs });
  }
  done.sort((a, b) => a.at - b.at);
  for (const d of done) {
    if (d.at > Date.now() - 86400e3 && total <= 1e9) break;
    rmTurn(d.n); unacked.delete(d.n); total -= d.size;
  }
}
setInterval(pruneTurns, 3600e3).unref();

function addBox(id, role, text, extra) {
  towerSend({ type: "addbox", session: id, role, text, extra: extra || {} });
}

// a session's stored cwd is interpreted PER MACHINE: if it doesn't fit this
// machine's whitelist (e.g. ~/code from a laptop, flown to a server), it deterministically
// remaps to <sess root>/<id> — the stored cwd stays untouched, so flying
// home restores the original workshop.
function effectiveCwd(id, cwdRaw) {
  let cwd = expandHome(cwdRaw || "");
  try {
    fs.mkdirSync(cwd, { recursive: true });
    cwd = fs.realpathSync(cwd); // /tmp is a symlink on macOS — claude encodes the RESOLVED cwd
  } catch (_) { cwd = ""; }
  if (cwd && inWhitelist(cwd)) return { cwd, remapped: false };
  const fallback = path.join(SESS_ROOT, id);
  fs.mkdirSync(fallback, { recursive: true });
  return { cwd: fs.realpathSync(fallback), remapped: true };
}

// the tower's run id + the prompt boxes that run carries (it sent them): every run-done of that run echoes
// them, so it lands exactly that run's boxes, whatever the tower has done since (see the tower's run-done)
const runRef = (cmd) => ({ rid: cmd.rid || null, boxKeys: Array.isArray(cmd.boxKeys) ? cmd.boxKeys : null });
function failRun(cmd, error) {
  addBox(cmd.session, "tool", "✗ " + error, { synced: true, err: true });
  runDone(cmd, { failed: true, error, unsent: true }); // bounced before the CLI ran: the prompt boxes stay pending
}

function run(cmd, attempt = 0) {
  const id = cmd.session;
  // a turn of this plane is still flying here (the tower lost track of it: e.g. this machine slept through
  // its limbo): no run-done — that would land the flying turn's plane — but run-busy, so the tower marks
  // the plane flying again and keeps this message ⏭ queued for when the turn lands
  if (procs.has(id)) {
    const t = procs.get(id), ref = t.meta.ctx.ref || {};
    log(`(${id}) run refused: a turn is still flying here — told the tower (its message waits as queued)`);
    towerSend({ type: "run-busy", session: id, rid: cmd.rid || null, flyingRid: ref.rid || null,
      flyingBoxKeys: ref.boxKeys || null, flyingSince: t.meta.start });
    return;
  }
  // cap: the tower sends the per-airfield value (UI-adjustable); env is the fallback
  const cap = Math.max(1, Number(cmd.cap) || MAX_CONCURRENT_TURNS);
  if (procs.size >= cap) { failRun(cmd, "ground crew busy (turn cap " + cap + ")"); return; }
  if (!TOKENS.length && process.env.ANTHROPIC_API_KEY && !isCodexModel(cmd.meta.model)) {
    failRun(cmd, "ANTHROPIC_API_KEY is set and no oauth tokens configured — that would bill cash, not the plan"); return;
  }

  let cwd, remapped;
  try { ({ cwd, remapped } = effectiveCwd(id, cmd.meta.cwd)); }
  catch (e) { failRun(cmd, "cwd: " + e.message); return; }

  const model = cmd.meta.model || DEFAULT_MODEL;
  if (isCodexModel(model)) { runCodex(cmd, cwd, remapped, model); return; }

  let resumeSid = cmd.meta.sidRunner === "codex" ? null : cmd.meta.claudeSessionId; // a codex thread id means nothing to claude
  let synthed = false;
  // resumable = clean history, ran here last, AND the transcript actually exists in
  // THIS effective cwd (claude locates sessions per-cwd — a remapped cwd, e.g. a
  // fork of an empty-cwd session, won't see the parent's transcript)
  const resumable = resumeSid && !cmd.meta.dirty && cmd.meta.sidHost === HOST_NAME &&
    fs.existsSync(path.join(os.homedir(), ".claude", "projects", encodeCwd(cwd), resumeSid + ".jsonl"));
  let trimmed = 0, trimErr = null;
  if (resumable && cmd.trim && cmd.trim.text) {
    try { trimmed = trimTranscript(cwd, resumeSid, cmd.trim.text); }
    catch (e) { trimErr = e.message; }
  }
  if (!resumable || trimErr) {
    if ((cmd.history || []).length) {
      try { resumeSid = synthTranscript(cwd, model, cmd.history); synthed = true; }
      catch (e) { runDone(cmd, { failed: true, error: "synthesis failed: " + e.message, unsent: true }); return; }
    } else resumeSid = null;
  }
  // the tower drops its trim marker once the transcript no longer needs it —
  // either the tail was cut in place, or a rebuild made the point moot
  const trimConsumed = !!(trimmed || synthed || cmd.trimSpent || cmd.priorSynthed);
  const sid = resumeSid || uuid();

  // context checkboxes (all live-verified on claude 2.1.207):
  //   useClaudeMd → the "project" setting source carries cwd CLAUDE.md
  //     (plus project skills/settings — they ride together)
  //   useSkills   → --disable-slash-commands kills ALL skills
  //   useMemory   → CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 (the env var; --bare and
  //     CLAUDE_CODE_SIMPLE=1 also work but break subscription oauth — unusable)
  const args = ["-p", cmd.prompt, "--output-format", "stream-json", "--verbose",
    "--model", model, "--setting-sources", cmd.meta.useClaudeMd ? "user,project" : "user",
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--allowedTools", cmd.meta.tools || DEFAULT_TOOLS, "--permission-mode", "dontAsk"];
  if (cmd.meta.useSkills === false) args.push("--disable-slash-commands");
  if (cmd.meta.systemPrompt) // part of the cache prefix — byte-stable across runs
    args.push(cmd.meta.systemMode === "replace" ? "--system-prompt" : "--append-system-prompt", cmd.meta.systemPrompt);
  args.push(resumeSid ? "--resume" : "--session-id", sid);
  // real fork: branch the parent's transcript under a NEW session id (full context
  // incl. tool results; the CLI mints the id — we pick it up from the result event)
  const forking = !!(cmd.meta.forkNext && resumeSid && !synthed);
  if (forking) args.push("--fork-session");

  const env = { ...process.env };
  env.AIRPORT_PLANE = id; // who's flying: tarmac.js marks the planes this one makes as its own
  delete env.ANTHROPIC_API_KEY; // subscription runs only — never bill cash by accident
  if (cmd.meta.useMemory === false) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // token: a plane may pin one (meta.token, 1-based, like its model); unpinned
  // planes ride the airfield's sticky failover index. cmd.useTok = this turn's
  // forced pick (the failover retry). Switching tokens = cold cache (per account).
  const pin = Number(cmd.meta.token) || 0;
  const tokUsed = cmd.useTok != null ? cmd.useTok
    : (pin >= 1 && pin <= TOKENS.length ? pin - 1 : tokenIdx);
  const tok = TOKENS[tokUsed] || null;
  if (tok) env.CLAUDE_CODE_OAUTH_TOKEN = tok;

  if (trimmed && attempt === 0)
    addBox(id, "tool", `✂ zapped tail cut off the transcript in place (${trimmed} record(s)) — warm resume, real history kept`, { synced: true, sys: true });
  if (synthed && attempt === 0)
    addBox(id, "tool", (cmd.meta.sidHost && cmd.meta.sidHost !== HOST_NAME
      ? `🛬 session flew to ${HOST_NAME} — transcript rebuilt here (one cold read)`
      : "⟲ transcript rebuilt from boxes (fresh cache prefix)")
      + (trimErr ? `\n(✂ tail-trim fell back: ${trimErr})` : "")
      + (remapped ? `\n🧭 hangar here: ${cwd} (stored cwd doesn't fit this machine)` : ""), { synced: true, sys: true });
  // everything the landing needs rides in meta.json (ctx), so a later crew can land it too
  const ctx = { cmd, attempt, model, sid, forking, synthed, trimConsumed, tokUsed, pin, hasTok: !!tok, ref: runRef(cmd) };
  try { launchTurn(id, "claude", ctx, { bin: CLAUDE_BIN, args, cwd }, env, null, cmd.prevTurn || null); }
  catch (e) { runDone(cmd, { failed: true, error: "spawn failed: " + e.message, synthed, trimConsumed, unsent: true }); }
}

// a claude turn's stream-json → boxes; its exit → failover retry or run-done
function claudeTurn(t) {
  const id = t.id, { cmd, attempt, model, sid, forking, synthed, trimConsumed, tokUsed, pin, hasTok } = t.meta.ctx;
  let finalResult = null, lastMsgUsage = null;
  const line = (ev) => {
    if (ev.type === "assistant") {
      if (ev.message?.usage) lastMsgUsage = ev.message.usage; // ctx size = LAST call, not the run's sum
      for (const c of ev.message?.content || []) {
        if (c.type === "text" && c.text?.trim()) t.box("ai", c.text, { synced: true });
        if (c.type === "tool_use") t.box("tool", ctxtrim.toolUseBoxText(c), { synced: true });
      }
    } else if (ev.type === "user") {
      for (const c of ev.message?.content || []) {
        if (c.type === "tool_result") {
          const r = ctxtrim.toolResultBoxText(c);
          if (r) t.box("tool", r, { synced: true, result: true });
        }
      }
    } else if (ev.type === "result") finalResult = ev;
  };

  const exit = (x, stderr) => {
    if (x.error) { // the CLI never started
      t.done({ failed: true, error: "spawn failed: " + x.error, synthed, trimConsumed, unsent: true });
      return;
    }
    const code = x.code;
    const failed = (code !== 0 && !finalResult) || finalResult?.is_error ||
      (finalResult?.subtype && finalResult.subtype !== "success");
    // account failover: allowance/auth smell → flip token, retry once
    if (failed && attempt === 0 && TOKENS.length > 1 &&
        LIMIT_RE.test(String(finalResult?.result || "") + " " + stderr)) {
      const next = (tokUsed + 1) % TOKENS.length;
      if (!pin) { // unpinned: the airfield's sticky default flips too
        tokenIdx = next;
        saveTokenIdx();
        towerSend({ type: "update", patch: { hosts: { [HOST_NAME]: { activeToken: tokenIdx + 1 } } } });
      }
      log(`(${id}) allowance/auth failure on token #${tokUsed + 1} — retrying on #${next + 1}${pin ? " (this turn only; plane pins #" + pin + ")" : ""}`);
      t.box("tool", `(account allowance hit on t${tokUsed + 1} — retrying this turn on t${next + 1}${pin ? "; the plane stays pinned to t" + pin : ""})`, { synced: true, sys: true });
      // retry resumes the SAME sid — the failed turn added nothing worth keeping.
      // trim/synth already happened on attempt 0: don't redo, but keep reporting it
      run({ ...cmd, useTok: next, trim: null, trimSpent: trimConsumed, priorSynthed: synthed || cmd.priorSynthed, prevTurn: t.tid,
            meta: { ...cmd.meta, claudeSessionId: sid, sidHost: HOST_NAME, dirty: false } }, 1);
      rmTurn(t.tid); // (already gone if the retry launched; a retry that bounced sent its own run-done)
      return;
    }
    if (failed)
      t.box("tool", "✗ " + (finalResult?.result || finalResult?.subtype || ("claude " + exitText(x))) + (stderr ? "\n" + stderr.slice(0, 500) : ""), { synced: true, err: true });
    const u = finalResult?.usage;
    t.done({
      // normal runs keep sid; a SUCCESSFUL --fork-session run gets the CLI-minted new
      // id from the result (a failed fork keeps the parent sid so the retry re-branches)
      claudeSessionId: (forking && !failed && finalResult?.session_id) ? finalResult.session_id : sid,
      sidHost: HOST_NAME, failed: !!failed, token: hasTok ? tokUsed + 1 : null,
      synthed: synthed || !!cmd.priorSynthed, trimConsumed,
      error: failed ? String(finalResult?.subtype || (x.lost ? "turn runner lost" : "exit " + code)) : null,
      stats: {
        // per-invocation numbers only (duration_api_ms / total_cost_usd are cumulative on --resume)
        ms: finalResult?.duration_ms || 0,
        cost: turnCost(Object.keys(finalResult?.modelUsage || {}).length === 1 ? Object.keys(finalResult.modelUsage)[0] : model, u),
        total: finalResult?.total_cost_usd || 0, // the CLI's running total for this transcript
        model,
        out: u?.output_tokens || 0, in: u?.input_tokens || 0,
        cread: u?.cache_read_input_tokens || 0, cwrite: u?.cache_creation_input_tokens || 0,
        ctx: lastMsgUsage
          ? (lastMsgUsage.cache_read_input_tokens || 0) + (lastMsgUsage.cache_creation_input_tokens || 0) + (lastMsgUsage.input_tokens || 0) + (lastMsgUsage.output_tokens || 0)
          : (u ? (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.input_tokens || 0) : 0),
      },
    });
    { const tc = turnCost(model, u); log(`turn done (${id}) failed=${!!failed} turn $${tc == null ? "?" : tc.toFixed(4)} (transcript total $${finalResult?.total_cost_usd || "?"})`); }
  };
  return { line, exit };
}

// ---------- the codex runner: gpt-* planes (OpenAI models on this machine's ChatGPT login) ----------
// One turn = `codex exec --json` (verified on codex-cli 0.153.4, 0.157.1 and 0.177.4):
//   • fresh thread: `codex exec … -C <cwd> -`; resume: `codex exec resume … <thread> -`; the prompt goes on stdin.
//     No sandbox, no approvals (--dangerously-bypass-approvals-and-sandbox), like claude planes' permission mode.
//   • the plane's system prompt (+ a short runner note) rides as `-c developer_instructions=…` on EVERY turn:
//     codex keeps it out of the thread, like claude's --append-system-prompt.
//   • the CLAUDE.md checkbox maps to codex's own project file: off = AGENTS.md ignored (project_doc_max_bytes=0),
//     on = AGENTS.md, or CLAUDE.md when there's no AGENTS.md.
//   • the thread id (thread.started) is stored as the plane's claudeSessionId, with sidRunner "codex".
// Codex threads can't be edited, trimmed or forked in place, so whenever a claude plane would REBUILD (edited or
// zapped history, a fork's first turn, a move between machines, a switch from a claude model) the codex runner
// starts a FRESH thread whose first prompt carries the visible conversation as text.
// Cost is API-equivalent (the ChatGPT plan itself pays nothing per turn): $/M tokens in / cached in / out.
// codex reports cached_input_tokens as a SUBSET of input_tokens; turn.completed usage is this turn only.
const isCodexModel = (m) => /^gpt-/.test(String(m || ""));
// OpenAI's standard tier, ≤272K input per request (developers.openai.com/api/docs/pricing, Dec 2026); a model
// missing here gets cost null ($?) rather than a guess
const CODEX_PRICES = {
  "gpt-6.3-astra": { in: 8, cached: 0.4, out: 40 }, "gpt-6.2-astra": { in: 8, cached: 0.4, out: 40 },
  "gpt-6-astra": { in: 10, cached: 1, out: 50 },
  "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 }, "gpt-6.1-sol": { in: 2, cached: 0.1, out: 10 },
  "gpt-6-sol": { in: 2, cached: 0.2, out: 10 }, "gpt-5.6-sol": { in: 5, cached: 0.5, out: 30 },
};
const CODEX_LIMIT_RE = /usage limit|rate.?limit|limit reached|hit your|quota|too many requests|\b429\b/i;
const codexThreadFiles = new Map(); // thread id -> rollout file path

// codex's own log of a thread: ~/.codex/sessions/Y/M/D/rollout-<ts>-<thread>.jsonl (newest days first)
function codexRollout(thread) {
  if (!thread) return null;
  const known = codexThreadFiles.get(thread);
  if (known && fs.existsSync(known)) return known;
  const ls = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch (_) { return []; } };
  let days = 0;
  for (const y of ls(CODEX_SESS)) for (const m of ls(path.join(CODEX_SESS, y))) for (const d of ls(path.join(CODEX_SESS, y, m))) {
    if (++days > 120) return null;
    const dir = path.join(CODEX_SESS, y, m, d), f = ls(dir).find((n) => n.endsWith("-" + thread + ".jsonl"));
    if (f) { codexThreadFiles.set(thread, path.join(dir, f)); return path.join(dir, f); }
  }
  return null;
}
// from codex's token_count records (one per model call): ctx = the thread's LAST call (input + output), and
// since = the usage of the calls made after `since` (ms) — an interrupted turn never gets its turn.completed
function codexCalls(thread, since) {
  const r = { ctx: 0, in: 0, cached: 0, out: 0 };
  try {
    const p = codexRollout(thread);
    if (!p) return r;
    const fd = fs.openSync(p, "r"), size = fs.fstatSync(fd).size, len = Math.min(size, 4 * 1024 * 1024), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"last_token_usage"')) continue;
      let o; try { o = JSON.parse(lines[i]); } catch (_) { continue; }
      const u = o.payload && o.payload.info && o.payload.info.last_token_usage;
      if (!u) continue;
      if (!r.ctx) r.ctx = (u.input_tokens || 0) + (u.output_tokens || 0);
      if (!since || !(new Date(o.timestamp).getTime() >= since)) break;
      r.in += u.input_tokens || 0; r.cached += u.cached_input_tokens || 0; r.out += u.output_tokens || 0;
    }
  } catch (_) {}
  return r;
}
function codexNote(model) {
  return `You are running on OpenAI ${model} through the Codex CLI (codex exec), driven by airport: each turn is one ` +
    `\`codex exec\` run started by airport's ground crew on "${HOST_NAME}". The user reads your replies as boxes on a ` +
    `web page, often on a phone: keep replies short and skimmable. If a system prompt below mentions Claude Code ` +
    `tools, use your shell and patch tools instead.`;
}
// a fresh thread's first prompt carries the visible conversation (user/ai boxes) as text
function codexHistoryText(history) {
  const turns = [];
  for (const b of history) {
    if (b.role !== "user" && b.role !== "ai") continue;
    const who = b.role === "ai" ? "assistant" : "user";
    if (turns.length && turns[turns.length - 1].who === who) turns[turns.length - 1].text += "\n\n" + (b.text || "");
    else turns.push({ who, text: b.text || "" });
  }
  if (!turns.length) return "";
  return "━━━ the conversation so far (rebuilt from the visible messages; earlier tool calls and their output are not included) ━━━\n\n" +
    turns.map((t) => `[${t.who}]\n${t.text}`).join("\n\n") + "\n\n━━━ the new message ━━━\n\n";
}
// "/bin/bash -lc 'ls -la'" → "ls -la" (and the "…" form codex uses when the command has single quotes)
function codexCommand(c) {
  c = String(c || "");
  let m = /^\S*\/(?:ba|z)?sh -l?c '([\s\S]*)'$/.exec(c);
  if (m) return m[1].replace(/'\\''/g, "'");
  m = /^\S*\/(?:ba|z)?sh -l?c "([\s\S]*)"$/.exec(c);
  if (m) return m[1].replace(/\\(["\\$`])/g, "$1");
  m = /^\S*\/(?:ba|z)?sh -l?c (\S+)$/.exec(c);
  return m ? m[1] : c;
}
// a limit hit's reset time, from this machine's newest codex limits reading
function codexResetNote() {
  const d = codexLimits();
  if (!d || !d.windows || !d.windows.length) return "";
  const w = d.windows.slice().sort((a, b) => b.used - a.used)[0];
  return w.reset && w.reset > Date.now() ? ` (Last reading here: ${Math.round(w.used)}% of a ${w.min >= 1440 ? Math.round(w.min / 1440) + "-day" : Math.round(w.min / 60) + "-hour"} window used, resets ${new Date(w.reset).toISOString().replace("T", " ").slice(0, 16)} UTC.)` : "";
}
// a limit hit goes on the G ring right away: this machine's newest reading, stamped now, with `reached` set
function reportCodexLimit(text) {
  const d = codexLimits() || { plan: null, windows: [] };
  towerSend({ type: "codex", data: Object.assign({}, d, { at: Date.now(), reached: `hit by a gpt plane on ${HOST_NAME}: ${String(text).slice(0, 160)}` }) });
}

function runCodex(cmd, cwd, remapped, model) {
  const id = cmd.session, t0 = Date.now();
  if (!CODEX_VERSION && !fs.existsSync(CODEX_BIN)) { failRun(cmd, `no codex CLI on ${HOST_NAME} (looked for ${CODEX_BIN}; set AIRPORT_CODEX_BIN)`); return; }
  const thread0 = cmd.meta.sidRunner === "codex" ? cmd.meta.claudeSessionId : null;
  const resumable = !!(thread0 && !cmd.meta.dirty && cmd.meta.sidHost === HOST_NAME && !cmd.meta.forkNext &&
    !(cmd.trim && cmd.trim.text) && codexRollout(thread0));
  const hist = resumable ? "" : codexHistoryText(cmd.history || []);
  const fresh = !!hist; // a rebuild: dirty / trim / fork / move / model switch reconciled by this run

  const dev = codexNote(model) + (cmd.meta.systemPrompt ? "\n\n" + cmd.meta.systemPrompt : "");
  const common = ["--json", "-m", model, "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
    "-c", "developer_instructions=" + JSON.stringify(dev),   // a JSON string is a valid TOML basic string
    "-c", "shell_environment_policy.inherit=all",
    "-c", cmd.meta.useClaudeMd ? 'project_doc_fallback_filenames=["CLAUDE.md"]' : "project_doc_max_bytes=0"];
  const args = resumable ? ["exec", "resume", ...common, thread0, "-"] : ["exec", ...common, "-C", cwd, "-"];

  const env = { ...process.env };
  env.AIRPORT_PLANE = id;
  delete env.CODEX_API_KEY; delete env.OPENAI_API_KEY; // the ChatGPT login only — never bill an API key by accident
  if (fresh)
    addBox(id, "tool", (cmd.meta.sidHost && cmd.meta.sidHost !== HOST_NAME && thread0
      ? `🛬 plane flew to ${HOST_NAME} — fresh codex thread here`
      : "⟲ fresh codex thread") + " (the visible conversation goes in as text: one cold read)"
      + (remapped ? `\n🧭 hangar here: ${cwd} (stored cwd doesn't fit this machine)` : ""), { synced: true, sys: true });
  // the prompt goes in on stdin (stdin.txt, through the runner)
  const ctx = { meta: { claudeSessionId: cmd.meta.claudeSessionId, sidHost: cmd.meta.sidHost, sidRunner: cmd.meta.sidRunner },
    model, resumable, thread0, ref: runRef(cmd) };
  try { launchTurn(id, "codex", ctx, { bin: CODEX_BIN, args, cwd }, env, hist + cmd.prompt, null); }
  catch (e) { runDone(cmd, { failed: true, error: "spawn codex failed: " + e.message, trimConsumed: false, unsent: true }); }
}

// a codex turn's --json events → boxes; its exit → run-done
function codexTurn(t) {
  const id = t.id, t0 = t.meta.start, { meta, model, resumable, thread0 } = t.meta.ctx;
  const acc = { thread: null, in: 0, cached: 0, out: 0, completed: false, err: "" };
  const tool = (name, input) => t.box("tool", ctxtrim.toolUseBoxText({ name, input }), { synced: true });
  const result = (s) => t.box("tool", s.length > 1500 ? s.slice(0, 1500) + `\n… [${s.length} chars]` : s, { synced: true, result: true });
  const line = (ev) => {
    const it = ev.item || {};
    if (ev.type === "thread.started" && ev.thread_id) acc.thread = ev.thread_id;
    else if (ev.type === "item.started" && it.type === "command_execution") tool("Bash", { command: codexCommand(it.command) });
    else if (ev.type === "item.completed") {
      if (it.type === "agent_message" && String(it.text || "").trim()) t.box("ai", it.text, { synced: true });
      else if (it.type === "command_execution") {
        const out = String(it.aggregated_output || "").trim(), code = it.exit_code;
        if (out || (code != null && code !== 0)) result(out + (code != null && code !== 0 ? (out ? "\n" : "") + `(exit ${code})` : ""));
      } else if (it.type === "file_change") {
        // ▸ Write / ▸ Edit with file_path first: the page's ✈ landed card picks these up
        for (const c of it.changes || []) tool(c.kind === "add" ? "Write" : c.kind === "delete" ? "Delete" : "Edit", { file_path: c.path });
        if (it.status && it.status !== "completed") result("(patch " + it.status + ")");
      } else if (it.type === "web_search") tool("WebSearch", { query: it.query || "" });
      else if (it.type === "mcp_tool_call") tool("mcp:" + (it.server || "?") + "." + (it.tool || "?"), it.arguments || {});
      else if (it.type === "error" && it.message) t.box("tool", "⚠ " + it.message, { synced: true, sys: true });
    } else if (ev.type === "turn.completed") {
      const u = ev.usage || {};
      acc.completed = true;
      acc.in += u.input_tokens || 0; acc.cached += u.cached_input_tokens || 0; acc.out += u.output_tokens || 0;
    } else if (ev.type === "turn.failed") acc.err = (ev.error && (ev.error.message || String(ev.error))) || "turn failed";
    else if (ev.type === "error" && ev.message) acc.err = acc.err || String(ev.message);
  };

  const exit = (x, stderr) => {
    if (x.error) { t.done({ failed: true, error: "spawn codex failed: " + x.error, trimConsumed: false, unsent: true }); return; }
    const code = x.code, wasStopped = t.stopped;
    const failed = code !== 0 || !acc.completed || wasStopped;
    // codex prints some refusals (usage limit, auth) only on stderr
    const errText = wasStopped ? "interrupted" : acc.err || stderr.trim().split("\n").filter((l) => /error|limit|denied|auth/i.test(l)).pop() || (code == null && !x.lost ? "stopped" : "codex " + exitText(x));
    const limit = failed && CODEX_LIMIT_RE.test(errText + " " + stderr);
    if (failed && !wasStopped) // (◼ already said so)
      t.box("tool", limit
        ? `✗ ChatGPT usage limit hit on ${HOST_NAME}: ${errText}\ncodex has one ChatGPT login per machine, so there's no failover: wait for the reset, fly this plane from another machine, or switch it to a Claude model.${codexResetNote()}`
        : "✗ " + errText + (stderr && !acc.err ? "\n" + stderr.slice(-500) : ""), { synced: true, err: true });
    const thread = acc.thread || (resumable ? thread0 : null);
    const calls = thread ? codexCalls(thread, acc.completed ? 0 : t0) : null;
    if (!acc.completed && calls) Object.assign(acc, { in: calls.in, cached: calls.cached, out: calls.out }); // ◼ / failed mid-turn
    const p = CODEX_PRICES[model];
    const cost = p ? Math.round(((acc.in - acc.cached) * p.in + acc.cached * p.cached + acc.out * p.out) / 10) / 1e5 : null;
    t.done({
      // a failed fresh start that never got a thread keeps the old id (and dirty), so the next ⚡ rebuilds again
      claudeSessionId: thread || meta.claudeSessionId || null, sidHost: thread ? HOST_NAME : meta.sidHost || null,
      runner: thread ? "codex" : meta.sidRunner || null,
      // any NEW thread reconciles edited history / a pending zap / a fork (its first prompt was the visible text)
      unsent: failed && !acc.in && !acc.out, // no model call happened: the prompt boxes stay pending for the next ⚡
      failed, token: null, synthed: !resumable && !!acc.thread, trimConsumed: !resumable && !!acc.thread,
      error: failed ? (limit ? "ChatGPT usage limit (codex, " + HOST_NAME + ")" : errText.slice(0, 200)) : null,
      stats: {
        ms: (x.at || Date.now()) - t0, cost: cost != null && (acc.completed || acc.in) ? cost : null, total: 0, model,
        out: acc.out, in: Math.max(0, acc.in - acc.cached), cread: acc.cached, cwrite: 0,
        ctx: calls ? calls.ctx : 0,
      },
    });
    if (limit) reportCodexLimit(errText);
    log(`codex turn done (${id}) failed=${failed} thread ${thread || "-"} turn $${cost == null ? "?" : cost.toFixed(4)} (API-equivalent)`);
    setTimeout(reportCodex, 1000); // the run just logged fresh limits: the G ring catches up
  };
  return { line, exit };
}

function runDone(cmd, extra) {
  towerSend(Object.assign({ type: "run-done", session: cmd.session }, runRef(cmd), extra));
}

// every process below pid, found through the parent links: codex starts its shell commands in their own
// process groups, so killing the turn's group alone would leave them running
function descendants(pid) {
  let out = "";
  try { out = require("child_process").execFileSync("ps", ["-A", "-o", "pid=,ppid="], { timeout: 5000 }).toString(); } catch (_) { return []; }
  const kids = new Map();
  for (const l of out.split("\n")) { const [c, p] = l.trim().split(/\s+/).map(Number); if (c && p) (kids.get(p) || kids.set(p, []).get(p)).push(c); }
  const all = [], todo = [pid];
  while (todo.length) for (const c of kids.get(todo.pop()) || []) { all.push(c); todo.push(c); }
  return all;
}
// ◼ the turn's runner leads its process group: signal the group (the runner ignores SIGTERM and records
// how the CLI ended; a marker file tells whichever crew lands the turn that it was stopped)
function interrupt(id) {
  const t = procs.get(id);
  if (!t) return;
  try { fs.writeFileSync(path.join(t.dir, "stopped"), ""); } catch (_) {}
  if (!t.pid) { const p = readJson(path.join(t.dir, "pids.json")); if (p) t.pid = p.runner; }
  const pid = t.pid, kids = pid ? descendants(pid) : [];
  if (pid) { try { process.kill(-pid, "SIGTERM"); } catch (_) {} }
  for (const p of kids) { try { process.kill(p, "SIGTERM"); } catch (_) {} }
  setTimeout(() => {
    if (pid && procs.get(id) === t) { try { process.kill(-pid, "SIGKILL"); } catch (_) {} }
    for (const p of kids) { try { process.kill(p, "SIGKILL"); } catch (_) {} }
  }, 5000);
  addBox(id, "tool", "◼ interrupted", { synced: true, sys: true });
}

// ---------- terminals (a real PTY, no native deps) ----------
// python3's pty module wins: BSD script(1) dies on node's socketpair stdio
// ("tcgetattr: Operation not supported on socket"). util-linux script(1)
// tolerates it, so linux-without-python still has a fallback; mac does not.
const HAVE_PY3 = (() => {
  try { return require("child_process").spawnSync("python3", ["-c", "import pty"], { timeout: 8000 }).status === 0; }
  catch (_) { return false; }
})();
const terms = new Map(); // termId -> child
function termOpen(m) {
  if (terms.has(m.termId)) return;
  let cwd;
  try { ({ cwd } = effectiveCwd(m.session, m.cwd)); }
  catch (e) { towerSend({ type: "term-exit", termId: m.termId, error: "cwd: " + e.message }); return; }
  const shell = process.env.SHELL || (os.platform() === "darwin" ? "/bin/zsh" : "/bin/bash");
  if (!HAVE_PY3 && os.platform() === "darwin") {
    towerSend({ type: "term-exit", termId: m.termId, error: "python3 required for the terminal on macOS" });
    return;
  }
  const [bin, args] = HAVE_PY3
    ? ["python3", ["-c", "import pty,sys; pty.spawn(sys.argv[1:])", shell, "-il"]]
    : ["script", ["-qfc", shell + " -il", "/dev/null"]];
  const env = { ...process.env, TERM: "xterm-256color" };
  delete env.ANTHROPIC_API_KEY;
  delete env.AIRPORT_PLANE; // a person's typing here, not the plane this crew may have been started by
  let child;
  try { child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] }); }
  catch (e) { towerSend({ type: "term-exit", termId: m.termId, error: "spawn: " + e.message }); return; }
  terms.set(m.termId, child);
  const cols = Math.max(20, Math.min(500, Number(m.cols) || 100));
  const rows = Math.max(5, Math.min(200, Number(m.rows) || 30));
  try { child.stdin.write(`stty cols ${cols} rows ${rows} 2>/dev/null; clear\n`); } catch (_) {}
  const onData = (d) => towerSend({ type: "term-data", termId: m.termId, data: d.toString("utf8") });
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", () => { terms.delete(m.termId); towerSend({ type: "term-exit", termId: m.termId }); });
  child.on("error", () => { terms.delete(m.termId); towerSend({ type: "term-exit", termId: m.termId, error: "terminal failed" }); });
  log(`term open ${m.termId} (${m.session}) @ ${cwd}`);
}
function termKill(termId) {
  const c = terms.get(termId);
  if (!c) return;
  terms.delete(termId);
  try { c.kill("SIGHUP"); } catch (_) {}
  setTimeout(() => { try { c.kill("SIGKILL"); } catch (_) {} }, 3000);
}

// ---------- git ops (rooted at the session's effective cwd) ----------
function gitOp(cmd) {
  const res = { type: "fs-res", reqId: cmd.reqId, ok: true };
  let root;
  try { root = effectiveCwd(cmd.session, cmd.cwd).cwd; }
  catch (e) { res.ok = false; res.error = e.message; towerSend(res); return; }
  const send = () => towerSend(res);
  const git = (args, cb) => execFile("git", args, { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: 20000 },
    (e, out, err) => cb(e && e.code === "ENOENT" ? Object.assign(e, { message: "git isn't installed on " + HOST_NAME }) : e, out, err));
  const sub = String(cmd.sub || "");
  if (sub === "status") {
    git(["status", "--porcelain=v1", "-uall"], (e, out, err) => {
      if (e) { res.ok = false; res.error = String(err || e.message).slice(0, 300); return send(); }
      res.text = out.toString().slice(0, 100000); send();
    });
  } else if (sub === "head") {
    // the file's content at HEAD ("" for files git doesn't know yet)
    let rel;
    try { rel = path.relative(root, fsSafe(cmd.session, cmd.cwd, cmd.rel)) || "."; }
    catch (e) { res.ok = false; res.error = e.message; return send(); }
    git(["show", "HEAD:" + rel.split(path.sep).join("/")], (e, out) => {
      res.text = e ? "" : out.toString().slice(0, 512 * 1024); send();
    });
  } else if (sub === "log") {
    git(["log", "--graph", "--format=%h\x1f%s\x1f%cr\x1f%D", "-n", "150"], (e, out, err) => {
      if (e) { res.ok = false; res.error = String(err || e.message).slice(0, 300); return send(); }
      res.text = out.toString().slice(0, 200000); send();
    });
  } else if (sub === "show" && /^[0-9a-f]{4,40}$/i.test(String(cmd.hash || ""))) {
    // -m --first-parent: merge commits show their diff vs first parent (plain `show` prints none)
    git(["show", "-m", "--first-parent", "--stat", "--patch", "--format=%h %s%n%an · %ar", String(cmd.hash)], (e, out, err) => {
      if (e) { res.ok = false; res.error = String(err || e.message).slice(0, 300); return send(); }
      let t = out.toString();
      if (t.length > 300000) t = t.slice(0, 300000) + "\n… [truncated]";
      res.text = t; send();
    });
  } else { res.ok = false; res.error = "unknown git op"; send(); }
}

// ---------- fs ops (rooted at the session's effective cwd) ----------
const READ_TEXT_CAP = 5 * 1024 * 1024, READ_BIN_CAP = 20 * 1024 * 1024;
const IMG_EXT = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon" };
function fsSafe(id, cwdRaw, rel) {
  const root = effectiveCwd(id, cwdRaw).cwd;
  const p = path.resolve(root, rel || ".");
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error("path escapes the session");
  return p;
}
function fsOp(cmd) {
  if (cmd.op === "git") { gitOp(cmd); return; } // async — sends its own fs-res
  const res = { type: "fs-res", reqId: cmd.reqId, ok: true };
  try {
    if (cmd.op === "list") {
      const p = fsSafe(cmd.session, cmd.cwd, cmd.rel);
      res.entries = fs.readdirSync(p, { withFileTypes: true })
        .filter((e) => e.name !== ".git" && e.name !== "node_modules" && e.name !== ".DS_Store")
        .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))
        .map((e) => {
          let size = 0;
          try { if (!e.isDirectory()) size = fs.statSync(path.join(p, e.name)).size; } catch (_) {}
          return { name: e.name, dir: e.isDirectory(), size };
        });
    } else if (cmd.op === "read") {
      const p = fsSafe(cmd.session, cmd.cwd, cmd.rel);
      const st = fs.statSync(p);
      if (!st.isFile()) throw new Error("not a file");
      const buf = fs.readFileSync(p);
      const mime = IMG_EXT[(path.extname(p).slice(1) || "").toLowerCase()];
      // read limits (Dec-15: ×10, from 512 KB / 2 MB): text up to READ_TEXT_CAP, images up to READ_BIN_CAP as base64;
      // cmd.raw (the tower's /p/ file links) also gets other binaries (.glb, .wasm, audio…) up to READ_BIN_CAP
      if (buf.subarray(0, 8192).includes(0) || mime) {
        res.binary = true; res.size = st.size;
        if ((mime || cmd.raw) && st.size <= READ_BIN_CAP) { res.b64 = buf.toString("base64"); if (mime) res.mime = mime; }
      } else {
        const CAP = READ_TEXT_CAP;
        res.text = buf.toString("utf8", 0, Math.min(buf.length, CAP));
        res.size = st.size; res.truncated = buf.length > CAP;
      }
    } else if (cmd.op === "write") {
      if (!cmd.rel || cmd.rel.endsWith("/")) throw new Error("bad filename");
      const p = fsSafe(cmd.session, cmd.cwd, cmd.rel);
      let st = null; try { st = fs.statSync(p); } catch (_) {}
      if (st && st.isDirectory()) throw new Error("is a directory");
      if (st && cmd.ifAbsent) throw new Error("already exists");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      // b64 = binary upload (pasted/attached images, files); text = editor saves
      const data = typeof cmd.b64 === "string" ? Buffer.from(cmd.b64, "base64") : String(cmd.text ?? "");
      fs.writeFileSync(p, data);
      res.size = typeof data === "string" ? Buffer.byteLength(data) : data.length;
    } else throw new Error("unknown op");
  } catch (e) { res.ok = false; res.error = e.message; }
  towerSend(res);
}

// ---------- tower connection (dial out + watchdog) ----------
let towerWs = null, pendingWs = null, connecting = false, lastAttempt = 0, reconnectTimer = null;
// ---- outbox: a tower restart / network blip must not lose a turn's boxes or its run-done ----
// While the socket is down, boxes/updates/run-done queue here (in order); on reconnect we
// auth first — reporting which turns are still flying and which finished meanwhile — then
// flush. fs/term replies aren't kept: the browser sockets that asked died with the tower.
// Capped at OUTBOX_MAX bytes (a long outage drops streaming boxes, never a run-done).
const OUTBOX = [];              // [{ s: json, type, session }]
let outboxBytes = 0;
const OUTBOX_MAX = 20_000_000;
const KEEP = new Set(["addbox", "run-done", "update", "ctxtrim-res"]);
function towerSend(obj) {
  const s = JSON.stringify(obj);
  if (towerWs && towerWs.readyState === 1 && !OUTBOX.length) {
    try { towerWs.send(s); return; } catch (_) {}
  }
  if (!KEEP.has(obj.type)) return;
  if (outboxBytes + s.length > OUTBOX_MAX && obj.type !== "run-done") return;
  OUTBOX.push({ s, type: obj.type, session: obj.session || null });
  outboxBytes += s.length;
}
function flushOutbox(ws) {
  let n = 0;
  while (OUTBOX.length && ws.readyState === 1) {
    const it = OUTBOX[0];
    try { ws.send(it.s); } catch (_) { break; }
    OUTBOX.shift(); outboxBytes -= it.s.length; n++;
  }
  if (n) log(`outbox: flushed ${n} message(s) held while the tower was unreachable`);
}
function scheduleConnect(ms) { // single pending redial — parallel timers seed flap loops
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, ms);
}
// ---- ◎ codex (OpenAI) limits on THIS machine: the same passive read as the tower's (codex logs its rate limits in its
// session files); sent to the tower when it changes and on every reconnect. The tower keeps the newest across machines.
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
let codexSent = "";
function reportCodex() {
  if (!towerWs || towerWs.readyState !== 1) return;
  const d = codexLimits(), s = d ? JSON.stringify(d) : "";
  if (!s || s === codexSent) return;
  try { towerWs.send(JSON.stringify({ type: "codex", data: d })); codexSent = s; } catch (_) {}
}
setInterval(reportCodex, 60_000).unref();

// ---------- ✻ claude processes on this machine ----------
// The tower asks ({type:"procs"}) while a browser is watching; the answer goes on the header next to the box's own
// count. Every claude (and codex) process counts, airport turn or not. Matched on the program itself, never on the
// whole command line: a prompt that mentions claude is not a claude, and neither is the Claude desktop app.
function countProcs(out) {
  const procs = { claude: { n: 0, rss: 0 }, codex: { n: 0, rss: 0 } };
  for (const l of String(out || "").split("\n")) {
    const m = l.trim().match(/^(\d+)\s+(.*)$/); if (!m) continue;
    const [a0, a1] = m[2].split(/\s+/), base = (p) => String(p || "").split("/").pop();
    const name = base(a0) === "node" ? (/claude-code\/cli\.m?js$/.test(a1 || "") ? "claude" : base(a1)) : base(a0);
    if (procs[name] && Object.hasOwn(procs, name)) { procs[name].n++; procs[name].rss += +m[1] * 1024; }
  }
  return procs;
}
function reportProcs() {
  execFile("ps", ["-axo", "rss=,args="], { timeout: 5000, maxBuffer: 10e6 }, (err, out) => {
    if (err || !towerWs || towerWs.readyState !== 1) return;
    try { towerWs.send(JSON.stringify({ type: "procs", procs: countProcs(out) })); } catch (_) {}
  });
}

function connect() {
  if (connecting) return;
  if (towerWs && towerWs.readyState === 1) return; // already up — a second dial makes the
  // tower supersede-close the live socket, whose close handler redials: a forever flap
  connecting = true; lastAttempt = Date.now();
  let ws;
  try { ws = new WebSocket(SERVER); } catch (_) { connecting = false; return; }
  pendingWs = ws;
  ws.addEventListener("open", () => {
    connecting = false; towerWs = ws;
    // auth goes straight out (ahead of the outbox). flying = turns still running here;
    // pendingDone = turns that ended while we were cut off (their run-done is in the outbox)
    // — so the tower keeps the first flying and lets the second land normally.
    try {
      ws.send(JSON.stringify({ type: "auth", role: "host", host: HOST_NAME, pass: PASS,
        info: { platform: os.platform(), sessRoot: SESS_ROOT, roots: WHITELIST,
                defaultModel: DEFAULT_MODEL, claudeVersion: CLAUDE_VERSION, tokens: TOKENS.length,
                maxTurns: MAX_CONCURRENT_TURNS, activeToken: TOKENS.length ? tokenIdx + 1 : 0,
                ctxtrim: 1, codex: 1, codexVersion: CODEX_VERSION,  // codex: this crew can fly gpt-* planes
                flying: [...procs.keys()],
                pendingDone: [...new Set(OUTBOX.filter((x) => x.type === "run-done" && x.session).map((x) => x.session)
                  .concat([...unacked.values()].map((x) => x.session)))] } }));
    } catch (_) {}
    flushOutbox(ws);
    codexSent = ""; setTimeout(reportCodex, 2000);
    log("tower connected");
  });
  ws.addEventListener("message", (e) => {
    let m = null;
    try { m = JSON.parse(typeof e.data === "string" ? e.data : e.data.toString()); } catch (_) { return; }
    if (!m || !m.type) return;
    if (m.type === "run" && m.session && m.meta) { run(m); return; }
    if (m.type === "interrupt" && m.session) { interrupt(m.session); return; }
    if (m.type === "fs" && m.reqId) { fsOp(m); return; }
    if (m.type === "ctxtrim" && m.reqId) { ctxTrimOp(m); return; }
    if (m.type === "procs") { reportProcs(); return; }
    if (m.type === "term" && m.termId) {
      if (m.action === "open") termOpen(m);
      else if (m.action === "in") { const c = terms.get(m.termId); if (c) { try { c.stdin.write(String(m.data || "")); } catch (_) {} } }
      else if (m.action === "kill") termKill(m.termId);
      return;
    }
    // a tower that acks run-done (and drops repeats): the ack ends the turn's folder; on hello, resend
    // any run-done it never acked (it may have died before handling it — a repeat is harmless)
    if (m.type === "run-done-ack" && m.turn) { unacked.delete(m.turn); rmTurn(m.turn); return; }
    if (m.type === "hello" && m.acks) { for (const x of unacked.values()) if (!OUTBOX.some((o) => o.s.includes(`"turn":"${x.turn}"`) && o.type === "run-done")) towerSend(x); return; }
    if (m.type === "auth-failed") { log("tower rejected the pass — check AIRPORT_PASS"); }
  });
  ws.addEventListener("close", () => {
    connecting = false;
    if (towerWs === ws) towerWs = null;
    if (towerWs && towerWs.readyState === 1) return; // a superseded/stale socket died — the live one stands
    scheduleConnect(5000);
  });
  ws.addEventListener("error", (e) => { log(`ws error: ${(e && (e.message || (e.error && e.error.message))) || "unknown"}`); });
  const p = setInterval(() => {
    if (ws.readyState === 1) { try { ws.send('{"type":"ping"}'); } catch (_) {} }
    else if (ws.readyState > 1) clearInterval(p);
  }, 30000);
}

log(`✈ airport ground crew '${HOST_NAME}' → ${SERVER}`);
log(`codex ${CODEX_BIN} (for gpt-* planes)`);
log(`state ${STATE_DIR} · claude ${CLAUDE_BIN} · default model '${DEFAULT_MODEL}' · auth ${TOKENS.length ? TOKENS.length + " oauth token(s), active #" + (tokenIdx + 1) : "ambient login"}`);
log(`cwd whitelist: ${WHITELIST.join(" · ")} (others remap to ${SESS_ROOT}/<id>)`);
scanTurns(); // before dialing: the auth then reports them (flying, or landed → run-done waiting in the outbox)
pruneTurns();
connect();
setInterval(() => {
  const up = towerWs && towerWs.readyState === 1;
  if (up) return;
  if (!connecting && Date.now() - lastAttempt > 15000) { log("watchdog: redialing tower"); connect(); return; }
  // a connect attempt can wedge without EVER firing close (seen on the mac
  // after sleep/dark-wake: "error" fires, "close" never does, `connecting`
  // sticks true and locks out every retry path) — force-reset stale attempts
  if (connecting && Date.now() - lastAttempt > 60000) {
    log("watchdog: connect attempt wedged — force reset");
    connecting = false;
    try { if (pendingWs) pendingWs.close(); } catch (_) {}
    connect();
  }
}, 30000);
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
