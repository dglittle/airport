#!/usr/bin/env node
// airport turn runner — one per turn, started DETACHED by the ground crew (its own session and process
// group), so a crew restart doesn't touch the turn. `node runner.js <turn dir>`:
//   reads  <dir>/spawn.json  {bin, args, cwd}   (the env is this process's own: the crew sets it)
//          <dir>/stdin.txt   (optional: the child's stdin, e.g. a codex prompt)
//   writes <dir>/out.jsonl   the child's stdout, byte for byte (the crew tails it)
//          <dir>/err.log     the child's stderr
//          <dir>/pids.json   {runner, child}
//          <dir>/exit.json   {code, signal, error?, at} once the child is gone (atomic: tmp + rename)
// The child stays in this process group: ◼ interrupt signals the group. The runner itself ignores
// SIGTERM/SIGINT/SIGHUP so it outlives the child and records how it ended (a SIGKILL takes both).
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const dir = process.argv[2];
const put = (name, obj) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f + ".tmp", JSON.stringify(obj) + "\n");
  fs.renameSync(f + ".tmp", f);
};
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => {});

let child;
try {
  const sp = JSON.parse(fs.readFileSync(path.join(dir, "spawn.json"), "utf8"));
  const stdinFile = path.join(dir, "stdin.txt");
  const stdin = fs.existsSync(stdinFile) ? fs.openSync(stdinFile, "r") : "ignore";
  const out = fs.openSync(path.join(dir, "out.jsonl"), "a");
  const err = fs.openSync(path.join(dir, "err.log"), "a");
  child = spawn(sp.bin, sp.args, { cwd: sp.cwd, stdio: [stdin, out, err] });
} catch (e) {
  put("exit.json", { code: null, signal: null, error: e.message, at: Date.now() });
  process.exit(0);
}
let ended = false;
const end = (o) => { if (ended) return; ended = true; put("exit.json", Object.assign(o, { at: Date.now() })); process.exit(0); };
child.on("error", (e) => end({ code: null, signal: null, error: e.message }));
child.on("exit", (code, signal) => end({ code, signal }));
if (child.pid) put("pids.json", { runner: process.pid, child: child.pid });
