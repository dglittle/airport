# ✈ airport — every claude session, one airfield

A system for managing Claude sessions, built on one idea:

> **A session is just data** — a message history plus a bag of parameters
> (model, cwd, system prompt, allowed tools, and *which machine it runs on*).
> Everything is data manipulation — edit, fork, delete, drag around — until you
> hit ⚡, which executes **one turn** of `claude -p` on the session's machine.

Lineage: this is the merger of two earlier projects — **corral**
(the single-machine original, sessions as a shelf-synced CRUD
collection) and **marina** (the multi-machine hub with
sailing, auth, and two-account failover). Airport takes the best of both.

## The shape

```
                    ┌── the UI (airport.html — served BY the tower, or open the file anywhere)
   phone/laptop ───▶│      browser speaks WS to the tower
                    ▼
   ┌────────────── TOWER (server.js — the always-on machine, e.g. a cloud VM) ─────────────┐
   │  • the shelf doc OWNS every session: params + full message mirror                     │
   │  • single merge point: writers send unversioned patches, tower fans versioned deltas  │
   │  • routes ⚡ run / interrupt / fs to the session's ground crew                         │
   │  • persists to airport-data.json; serves the UI; optional passphrase + TLS            │
   └───────▲──────────────────────────▲──────────────────────────────▲─────────────────────┘
           │ dial-out WS              │ dial-out WS                   │ dial-out WS
   ┌───────┴────────┐        ┌────────┴───────┐              ┌────────┴───────┐
   │ GROUND CREW    │        │ GROUND CREW    │              │ GROUND CREW    │
   │ (daemon.js)    │        │ (daemon.js)    │              │ (daemon.js)    │
   │ mac laptop     │        │ the cloud VM   │              │ any other      │
   │                │        │ box itself     │              │ machine…       │
   └────────────────┘        └────────────────┘              └────────────────┘
```

- **Tower** (`server.js`) — one service on the always-on machine. Holds the
  sessions **shelf doc** (merged with the 75-line
  [shelf](https://github.com/dglittle/shelf) library), fans deltas to everyone,
  and relays runs/interrupts/file-ops down to the right machine.
- **Ground crew** (`daemon.js`) — one bare-bones daemon per machine. Dials OUT
  to the tower (laptops behind NAT need no inbound port), spawns
  `claude -p --resume` turns (detached, under `runner.js`, so restarting the
  daemon doesn't touch them), streams events back as box patches, and does
  ✂ auto-trim on the transcripts it holds (`ctxtrim.js`). Generic by
  design: point it at a tower, give it a name, done.
- **UI** (`airport.html`) — the tarmac. Served by the tower at `/`.

## The tarmac (spatial memory contract)

The main view is a **square** (an apron). Sessions are planes parked on it at
x/y *fractions* of the square — and **every size on the apron is a fraction of
the square's side too** (a plane's disc is ⅛ of the side). So the field is
spatially IDENTICAL on your phone and your desktop: same places, same relative
sizes, just bigger on the big screen. Your spatial memory transfers exactly.

Drag to park, tap to board. **Bright = ready**: it landed since you last looked
(or failed, with a red **!**, or was marked unread). Every other tile's picture
and name are dimmed, so the ready ones show from across the room; `--notready`
and `--notready-name` at the top of `airport.html` are how much (.35 and .5; 1 =
no dimming). Rings: amber = flying (turn
running), green = cache-hot (ran within the 1h prompt-cache TTL; muted once
you've looked), white = ready but no longer hot, dashed and grey = its machine
is offline. A faint white outline = the tile whose square is open beside this one. ✉ mark unread, like Gmail: in a plane, the ✉ by ‹ goes back to the
tarmac and leaves it bright; on the tarmac, long-press a tile (phone) or
right-click it (laptop) to flip it (bright ⇄ dim, without opening it). The mark
syncs to every device and stays until you open the plane again. Drag on empty
tarmac to rubber-band select several planes; dragging any selected plane moves
the whole group.

**▦ Tarmacs inside the tarmac.** A tile can be a whole tarmac of its own: the
same square, the same size, with its own planes (and more tarmacs) parked on
it. Its face is a tiny picture of the real thing, everything where it's parked,
zoomed in as far as fits, and ringed by its state (amber flying, white ready, red failed, green hot), the
ready ones bright; its pips add up everything inside, however deep: ready top-right, red **!** =
a turn failed and you haven't looked, ⏭ queued.

- **Go in and out.** Tap one: the tarmac you're on slides left (up on a tall
  screen) and the new one takes the middle. Tap any empty spot of the one
  peeking in, or pull it, to bring it back; or tap its name in the header
  (`✈ airport › Lay of the land`), ‹, or Esc. The one you left stays peeking
  until you ✕ it or tap empty tarmac (with tiles selected, that tap clears
  the selection first). A reload comes back to the tarmac you were on.
- **Light from out of sight.** Something ready on a tarmac further up (the one
  before, or any above it) but past the edge of the screen shines in as a soft
  white light at that edge, level with where it's parked. `--glow` near the top
  of `airport.html` sets how strong.
- **The lamp.** A tiny dot in the page's very top-left corner is lit while
  anything is ready, on whatever tarmac, so you can see it with another window
  over the rest. The plane you have open counts too if it landed while you were
  in the other window; coming back to the page puts that out.
- **Move things.** Drag between any two tarmacs on screen. Drop on a ▦ tile =
  the next free place in it; hold over it and it slides open so you can choose
  the place; hold at the screen's edge and the next tarmac slides in. Every
  move has an undo. Planes, notes, embers and tarmacs all go anywhere (a
  tarmac can't go inside itself).
- **Make one.** Select some tiles and tap **▦ group** (each keeps its place),
  or ＋ → ▦ tarmac. What you create with ＋ parks on the tarmac you're looking at.
- **⋯** in the header: rename, mark everything in it read (long-press its tile
  does that too), move it, or empty and remove it. Removing a tarmac never
  deletes a plane: its tiles move up a level.
- **Planes made by a plane** (`tarmac.js new` from its turn) remember it
  (`parent`). From the third one on they get a tarmac together, beside it,
  named after it; 💬 in that tarmac's header opens the plane that made them
  with the question ready to send. Remove that tarmac and it won't make another.
- **A plane is a square too.** Tap one and the tarmac slides over the same way;
  the plane's square has two things: its latest response (the type shrinks a
  little so all of it shows, and on a tall screen the square stretches down for
  a long one; one that's still too long starts at its top and scrolls)
  and the box to type or 🎙 dictate in. On top, small and dim, is the last thing
  you said (two lines; tap for all of it). While it's flying one more line says
  for how long. The header shows its status, the same as on
  its full page (model, account, context size, cache heat, lamps; tap for the
  card). ⚡ becomes ⏭ (queue) and ◼ stops it. Tap the
  tarmac, ‹ or Esc to go back, or another plane on it to swap. **⤢ full page**
  on its corner is everything else (every box, files, terminal, flight plan);
  ‹ there comes back to the square. Notes, embers and brand-new planes open
  their full page.
- **📋 The whiteboard: what stays in view while you talk.** A reply is gone from sight
  when the next one comes; the whiteboard is a pane of its own beside the chat that
  stays put, like one on the wall next to two people talking. The plane keeps it
  (a todo list, a plan, what's been decided) with `tarmac.js whiteboard`, and the
  briefing tells it how: short, always true, and not repeated in its replies.
  - In a plane's square it sits on a shelf right above the box you type in, under
    the reply; when the square is big (a computer, a tablet) it's a column on the
    right instead. Both get what they need; when that's more than there is, the
    whiteboard gets what the reply leaves, at least 42%, and starts at the first line
    that's new or still to do. Drag the edge between them (on a shelf its title works
    too) to give either one more: that's kept per plane on this device, and a double
    tap on the edge goes back to automatic. On the full page it folds open above the feed.
  - An amber dot marks each line the plane's last turn changed.
  - It's yours too: tap a box to tick it, ✎ to edit or wipe it, or 📌 on a reply
    to keep that reply on the whiteboard (that starts one if there is none). The plane hears about your change with your
    next message, in a small 📋 box of its own; the whiteboard never starts a turn.
  - Wiped, it stays as a slim dashed line (`📋 whiteboard empty · 2m`), so you can see
    that this plane knows about whiteboards; tap it to write on it. A plane that has
    never written or been told of one shows nothing.
  - A plane learns about the whiteboard from the briefing. A plane that was never
    briefed, or was before the whiteboard existed, needs a 🧭.
- **Done with a plane? ✕ on its square lands it.** The ✕ (right of ⤢) turns into
  a ? for a few seconds; tap that and the plane is off, and you're back on
  the tarmac it was on, with nothing open. It isn't deleted: it goes to the **🛖 hangar** with its whole conversation, queued messages and
  draft. The 🛖 button on the airport's bottom-left corner lists what's in there:
  ↩ puts one back where it was parked, ✕ deletes it for good. The bar on top has
  undo for 7 seconds, and a plane that's flying is only stopped once that's
  gone. In the hangar nothing flies: ⏰ timers pause, the queue is held, and
  what its embers have to say waits as ⏭ queued. Embers themselves keep burning,
  and a ▦ tarmac stays when its lead lands.
- A plane that's on a ▦ tarmac has a strip on top of its full page: the tarmac's
  name (tap to move the plane) and its neighbours, one tap away. On the airport
  itself, "▦ airport ▾" in the flight plan does the same move.

The page loads light: the tarmac needs every plane's settings and status but
not its conversation, so a plane's boxes are fetched when you board it (a big
one shows "loading boxes…" for a moment) and then stay live until the page
reconnects. See *Lite browsers* under Protocol.

Not every tile is a claude session: **📝 notes** (＋ → "📝 note") are plain
text files living in the shelf doc itself — no machine, no model, no
transcript. A note parks on the tarmac like any plane (dashed border), boards
into a monaco editor (markdown, autosaved as you type, synced to every open
browser), and turns bright (ready) when edited on another device. Good for todo
lists and scratch pads that should live where the work lives.

## A session's life

- **Boxes.** The feed is `messages{m000001…}`: `user` / `ai` / `tool` boxes.
  `synced` means "the real transcript on disk already reflects this box".
- **⚡ run** = prompt is the trailing *unsynced user* boxes; the daemon resumes
  `claudeSessionId` when the history is clean AND the session last ran on this
  machine; otherwise it **synthesizes a fresh transcript** from the boxes (see
  [SYNTHETIC.md](SYNTHETIC.md)) and resumes that.
- **Editing or deleting synced history sets `dirty`** → the next ⚡ rebuilds the
  transcript from the boxes. You're choosing mirror-over-reality (the rebuilt
  transcript has only user/ai text — thinking and tool traffic don't survive);
  a ⟲ box notes it. Cost: one cold cache read. Two exceptions:
  - **deleting only tool/sys boxes** (▸/→/◼/🛬/⟲ chips) never dirties — they're
    display artifacts, absent from rebuilds anyway.
  - **turn-aligned tail deletes get ✂ tail-trim instead**: when every deleted
    user/ai box sits at the end of the history and the cut lands on a turn
    boundary (the common case: zapping a trailing detour), the daemon cuts the
    REAL transcript in place right before that turn's prompt record and
    resumes the same session id. The surviving file is a byte-prefix of what
    earlier turns cached → warm resume (within the 1h TTL), and the remaining
    history keeps its real thinking + tool traffic. A ✂ box notes it; any
    doubt (ambiguous/missing prompt match) falls back to the ⟲ rebuild.
- **✂ auto-trim** (the header's ✂). Shrinks a plane's REAL context, its
  Claude Code transcript, by 10 / 25 / 50%, cheapest loss first. Deleting tool
  boxes can't do this (they're a display mirror), and a ⟲ rebuild throws away
  all tool traffic and thinking. The panel shows the context size, what it's
  made of (tool results, tool-call inputs, thinking, text, reminders, system
  prompt), and per choice what would go, the estimated new size and the cost
  of the cold cache write the next turn pays. The ground crew holding the
  transcript (`ctxtrim.js`, run by `daemon.js`) works through the hierarchy
  and stops as soon as the target is reached:
  1. truncate the biggest old tool results to head + tail, with
     `[✂ trimmed N chars on <date> — airport auto-trim]` in between;
  2. replace old tool results, oldest first, with
     `[✂ removed: <tool> result, N chars on <date> …]`;
  3. drop old thinking blocks, oldest first (they're signed, so all or nothing);
  4. collapse long string fields in old tool calls' inputs.

  Never touched: the last two turns (or the newest ~20% when one giant turn
  is most of the context), every user and assistant text, reminders, the
  system prompt. The file stays resumable: tool_use/tool_result ids stay
  paired, thinking-only records are spliced out with their children
  re-parented, every other line keeps its bytes, and it's rewritten
  atomically under the same session id. The original stays next to it as
  `<sid>.jsonl.pretrim-<stamp>` (the newest 3 are kept), and **↶ undo** in the
  panel puts it back until the next turn runs (only if the file is still
  exactly what the trim wrote). Trimmed items' boxes get a dashed ✂ mark (they
  still show the original), a ✂ note box logs what was done, and the context
  number shows `~estimate` until the next turn measures it. Refused while the
  plane flies, when its history is edited (the next turn rebuilds anyway), or
  before a fork's first turn. Sizes are estimates: per-kind weights measured
  on claude-opus-5-5 (per char, a thinking signature costs ~⅕ of a tool
  result), scaled to the plane's last measured context; real drops came in
  within ~10% (833k → 388k measured for a 50% trim).
- **Fork** (⑂) branches a session. When the parent is clean, it's a REAL fork:
  the first ⚡ runs `--resume <parent> --fork-session`, branching the actual
  transcript (tool results + thinking included) under a new session id — one
  cold cache write (session-scoped prompt cache follows the session id, so
  forks can't cache-hit the parent; measured on 2.1.207). If the parent has no
  resumable transcript (or edited history), it falls back to a mirror fork:
  `dirty` + text-only rebuild. **Delete** removes a session from the doc
  (transcript files stay on disk).
- **☁️ An airfield you only pick by hand.** Some airfields shouldn't be chosen for
  you, like a ground crew that rents a machine for each plane. Two fields on the
  airfield in the shelf doc (set once, they stay): `byHand: true` = new planes, the
  quick plane and `tarmac.js new` never default to it, and the header leaves it out of
  its machine counts; `note` = a line shown when you pick it, such as what it costs.
  Its planes wear a ☁️ badge: blue while the plane's `cloud` field is `"on"` (or it's
  flying), grey otherwise; the crew sets that field. Set them with
  `POST /update {pass, patch: {hosts: {<name>: {byHand: true, note: "…"}}}}`.
- **⇥ detours (side questions).** The composer's ⇥ raises the session's
  `indent`: every new box — yours AND claude's — is stamped with that depth by
  the tower and renders indented. Ask the tangent, get the answer, then hit ✕
  on the detour bar to zap the whole indented run in one go (nested detours
  ride along). A tail zap takes the ✂ tail-trim fast path (warm cache, real
  history kept — see above); zapping a detour you've since continued past
  rebuilds instead. ⇤ steps back to the main line *keeping* the boxes.
- **Flying** (marina's sailing): change the session's *airfield* in its flight
  plan — the next ⚡ rebuilds the transcript on the new machine (one cold read,
  🛬 box). A stored cwd that doesn't fit the target machine's whitelist remaps
  deterministically to `<sess-root>/<id>` WITHOUT touching the stored value —
  fly home and the original workshop is back.
- **File columns.** In landscape, each session gets explorer + file viewer
  columns rooted at its cwd (relayed tower→daemon), with a monaco editor and
  unsaved-edit drafts. Small images preview inline (base64 through the relay).
- **Files on a phone.** A phone (coarse pointer, short screen side < 500px)
  never gets the three columns. Instead the header's 📁 pushes the explorer as
  a whole page, a file pushes the viewer, and ‹ or the system back gesture
  pops (each step is a history entry). In landscape an open file sits beside
  the chat. Narrow windows on a desktop get the same pages.
- **✈ landed.** After each turn, a card lists the files its ▸ Write/Edit tool
  calls touched under the cwd (＋ wrote, ± edited); tap one to open it. Files
  made through Bash don't show up there.
- **⎇ git view.** The explorer header's ⎇ flips the file column to git: the
  changed files (click one = monaco diff of HEAD vs working tree in the file
  view), then every commit with a VS-Code-style graph gutter (click one = its
  patch). 📁 flips back to files.
- **>_ terminal.** Inside a session, the header's `>_` swaps the feed for a
  live terminal on the session's machine, opened at its cwd. Real PTY via
  python3's pty module — macOS `script(1)` can't take node's socketpair stdio
  (util-linux `script -qfc` is the no-python fallback on linux). The tower
  reaps PTYs when the browser disconnects or the plane is closed.
- **Context checkboxes** (in the flight plan; all live-verified on claude
  2.1.207 — any change = cold cache next run):
  - **CLAUDE.md** (default OFF): adds the `project` setting source
    (`--setting-sources user,project`), which loads the cwd's CLAUDE.md — and
    with it project-level skills/settings/hooks (they ride together; there is
    no finer switch).
  - **memory** (default ON): the auto-memory feature (MEMORY.md under
    `~/.claude/projects/<cwd>/memory/`). Off = spawn with
    `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. (Beware `--bare` and
    `CLAUDE_CODE_SIMPLE=1`: they also disable it but break subscription oauth.)
  - **skills** (default ON): off = `--disable-slash-commands`, which unlists
    ALL skills (user and project level).
- **🧭 briefing button** (composer): stows a stock user box that tells the
  session's Claude how airport drives it — turn mechanics, box mirror/rebuild
  rules, rendering, file delivery — templated with that plane's live setup
  (cwd, machine, model, context toggles). Like a skill, but it works even when
  the session runs with skills/CLAUDE.md off, and there's nothing to copy into
  each cwd. It's a pending box: stack your actual ask on top, then ⚡. With
  `AIRPORT_OWNER` set on the tower, it names you ("Greta may edit past
  boxes…"); unset, it says "the user".
- **⚡ quick plane** (top of the ＋ sheet, shown when the tower has a quick-plane
  file). One tap rolls out a plane and opens it: no name, machine, folder or
  model to pick. Everything comes from one file on the tower (`AIRPORT_QUICK`,
  default `~/.airport/quick.md`), re-read within ~5 s of a save:

  ```
  ---
  # comment lines start with #
  button: ⚡ quick plane
  title: new plane
  model: claude-fable-5-2
  hosts: laptop, vm
  cwd: ~/notes
  claudemd: off
  memory: off
  skills: off
  system: replace
  ---
  The system prompt. Plane "{id}" on "{host}", started in {cwd}.

  {brief}
  ```

  Every key is optional. `hosts` is a list: the first airfield that's online
  gets the plane (none listed = any online one). Without `cwd` the plane gets
  its own folder under the airfield's session root. The three context switches
  default to off here, and `system` is `replace` (the text IS the system
  prompt) or `append`. The prompt takes the briefing's placeholders (`{id}
  {owner} {cwd} {model} {host} {tower} {claudemd} {memory} {skills}`) plus
  `{title}` and `{brief}`, the 🧭 briefing itself; the tower's `brief.md` notes
  ride along only when the plane lands on the tower's own machine. A typed name
  becomes the plane's id and title; with none, the id is `q-<MMDD>-<HHMM>` and
  the title comes from the file. The prompt is fixed when the plane is rolled
  out, so later edits to the file reach new planes only.

  `{recent}` gives a fresh plane a little shared history: the last prompts
  across **every** plane, newest first, one line each (when, which plane, the
  prompt, and the first line of the reply). The tower keeps that list
  (`doc.recent`, the last 20) from the planes' own boxes, so nothing has to
  write it: ⏰ timer wakes, ⛽ pump messages, 🧭 briefings, 📋 whiteboard notes and
  🔥 ember tells don't count, a turn still flying shows no reply yet, and a prompt outlives
  its plane being removed. `recent: N` in the header sets how many lines
  `{recent}` lists (default 8, 0 = none). From a shell:
  `node tarmac.js recent [n]`.
- **📎 attach / paste / drop** a file or image into the composer: it's saved
  into the session's cwd and referenced in your message.
- **Per-turn cost.** Every landed turn pins its stats on its last ai box:
  time, cost, output tokens, cache read/write. The cost is computed from the
  turn's own `usage` × the model's price (the CLI's `total_cost_usd` is
  cumulative over a resumed transcript, so it isn't per-turn).
- **🖼 plane icons.** `POST /icon {pass, session, png: base64}` (any PNG ≤ 1 MB)
  gives a plane a picture on the tarmac in place of its emoji.

## 🪐 gpt planes: OpenAI models through the codex CLI

Pick **🪐 astra 6.3 (gpt-6.3-astra)** or **☀ sol 6.2 (gpt-6.2-sol)** as a
plane's model and its turns fly on the [codex CLI](https://github.com/openai/codex) on the
airfield's own ChatGPT login (`~/.codex/auth.json`), not on claude. Everything
else (boxes, ⚡ / ◼ / ⏭ queue, files, terminal, flight plan) works the same.
Which models a ChatGPT login can use depends on the codex version: `codex
debug models` lists them (gpt-6.3-astra needs codex ≥ ~0.177), so keep the
CLI current on every airfield. A plane set to an older model (gpt-6-astra,
gpt-5.6-sol, …) keeps flying on it.

- **A turn** is `codex exec --json` in the plane's cwd (or
  `codex exec resume <thread>`), prompt on stdin, with no sandbox and no
  approvals (`--dangerously-bypass-approvals-and-sandbox`), in its own process
  group; ◼ also kills the shell commands codex started in groups of their own.
  Its events become the usual boxes: replies → ai boxes, shell commands →
  `▸ Bash` + output, file edits → `▸ Write` / `▸ Edit` (so ✈ landed lists
  them), web searches → `▸ WebSearch`.
- **The thread id** is stored as `claudeSessionId` with `sidRunner: "codex"`;
  the next turn resumes it when the history is clean and it last ran on this
  machine.
- **System prompt:** a short runner note ("you're on codex, driven by airport")
  plus the plane's system prompt go in as `-c developer_instructions=…` on
  every turn (kept out of the thread, like `--append-system-prompt`).
  The **CLAUDE.md** checkbox maps to codex's project file: off = AGENTS.md is
  ignored (`project_doc_max_bytes=0`), on = AGENTS.md, or CLAUDE.md when the
  cwd has no AGENTS.md. The memory and skills checkboxes don't apply.
- **Cost** is API-equivalent (the ChatGPT plan itself pays nothing per turn):
  OpenAI's standard API prices per M tokens in / cached in / out: astra 6.3
  $8 / $0.40 / $40, sol 6.2 $2 / $0.10 / $10 (the older models are in
  `CODEX_PRICES` in daemon.js; a model missing there shows `$?`). Codex's
  `cached_input_tokens` is a subset of `input_tokens`. The tower
  keeps Σ per thread. The context number is the thread's last model call,
  read from codex's own log (`~/.codex/sessions/…/rollout-*-<thread>.jsonl`).
  Most of a short turn is codex's ~11k-token cached prefix.
- **Rebuilds = a fresh codex thread.** A codex thread can't be edited, cut or
  branched in place, so wherever a claude plane would rebuild its transcript
  (✎ edited or deleted history, a ⇥ detour zap, a ⑂ fork's first turn, a move
  to another machine, a switch from a claude model) the next turn starts a
  FRESH thread whose first prompt carries the visible conversation as text
  (⟲ box; tool output and reasoning don't survive). Switching back to a claude
  model rebuilds a claude transcript the usual way. Switching between two gpt
  models keeps the same codex thread (codex adds a ⚠ note that the thread was
  recorded on the other model).
- **Claude planes only, for now:** ✂ auto-trim (the button is dimmed and the
  tower refuses it), and full-context ⑂ forks (a gpt plane's fork is always a
  text fork). Briefings, ⛽ pumps and ⏰ wakes work (a pump turn is a fresh
  thread each time).
- **Usage:** codex has ONE ChatGPT login per machine, so there's no failover.
  A turn refused for the limit gets a clear ✗ box ("ChatGPT usage limit hit on
  <machine>", with the last reading's reset time), its prompt stays pending
  for the next ⚡, and the **G** ring turns red with "limit reached" until a
  later codex run reads fresh limits.
- **Setup:** each ground crew needs the codex CLI, logged in. It looks for
  `AIRPORT_CODEX_BIN`, then `/opt/homebrew/bin/codex`, `/usr/local/bin/codex`,
  then `codex` on PATH. A crew older than this feature can't fly gpt planes
  (the tower says it needs a restart).

## Planes that fly themselves

- **⏭ queue.** Typing while a plane is flying queues the message; it goes out
  as the next turn when the current one lands cleanly. A failed or ◼-stopped
  turn holds the queue until you ⚡. If the airfield is at its turn cap or
  offline, any message you send waits as ⏭ queued too, and flies by itself when
  a slot frees or the machine is back (longest waiting first).
- **✗ unsent.** A message sitting in an idle plane that nothing will send (the
  turn before it failed or was stopped, or you ＋-stowed it) turns the whole
  plane red, until you ⚡ it or delete it.
- **⛽ pump planes** (`pumpText` in the flight plan). ⛽ resends the same
  message, first zapping the previous pump turn (✂ tail-trim when it can, so
  the cache stays warm). The transcript is always *base + one pump*: it never
  grows, never needs compacting, and the last pump's output stays on screen.
  Good for "check the inbox", "summarize what changed" and similar.
- **⏰ wake timer** (`wakeEvery` minutes, ≥ 5). The tower flies the plane on
  a clock: a pump plane pumps; any other plane gets `wakeText` (default
  "⏰ wake") as a new turn. A wake that can't fly (flying, airfield offline or
  at its cap) just retries next minute; `wakeGate` (default 0.8) skips wakes
  while every account's 5h use is at or above the gate. `POST /wake {pass, id}`
  fires one now.
  Setting the timer (or changing its interval, or switching it back on) starts
  its clock: the first wake comes one interval later, never immediately.
- **tarmac.js** is a plain CLI over the tower (`ls`, `show`, `recent`, `say`, `queue`,
  `wake`, `new`, `set`, `whiteboard`, `usage`, `ember`), e.g. for a plane that oversees other planes.
  `new --folder <name>` parks the plane on that ▦ tarmac (made if missing;
  `none` = the airport). In a turn it knows which plane is asking: the ground
  crew sets `AIRPORT_PLANE` to the plane's id.
  `whiteboard <id> write|add|tick|untick|edit|clear` changes a plane's 📋 whiteboard and
  prints the result (`whiteboard` alone prints how). If the user changed the whiteboard
  and the plane hasn't seen it yet, `write` refuses once and shows the new one.

## 🔥 Ember tiles: work longer than a turn

A plane's turn ends when it replies. Work that has to keep going (a batch of
hundreds of sessions, a long eval, something waiting on CI) runs as an
**ember**: long-running work with a URL that serves a dashboard, a live state
stream and a stop button. Each ember is **its own process**: it outlives the
turn that started it, and airport only shows and steers it. The contract (plus
a minimal example and a client) is at
[github.com/dglittle/ember](https://github.com/dglittle/ember).

- **A tile** is `{kind:"ember", url}` on the tarmac: `tarmac.js ember <tile>
  <url> --owner <plane>`, or 🔥 ember in the roll-out sheet. The key, if any,
  rides in the URL as `#k=…`.
- **The tower watches it.** It subscribes to the ember's `/state` (SSE over
  HTTP/2, one connection per origin) and stamps a small summary on the tile
  as `em`, at most every 2 s and only on change. The tile shows the status,
  `done/total` and a progress bar. A running ember whose heartbeat is over 90 s
  old shows as **stalled**. One the tower can't reach shows as **unreachable**,
  and the tower retries with backoff. The ring stays muted while it runs and
  once you've looked; a new finish or trouble shows at full brightness.
- **A live tile** (`frame: true`, e.g. `tarmac.js set <tile> frame=true`): instead of
  its picture, the tile shows the ember's own page in a small iframe. The iframe is laid out at a fixed
  260×260 CSS px and scaled to the tile, and it ignores the pointer, so the tile still drags and opens.
  An ember can tell it's on the tarmac (framed, and its viewport ≤ ~420 px) and draw a compact
  dashboard for that size. Each live tile holds its own `/state` stream open.
- **Opening the tile** shows the ember's own dashboard in an iframe, under a
  native bar: ⏸ ▶ ■ (whatever its `controls` allow), ↗ to open it in its own
  tab, the plane its messages go to, and ✕ to remove the tile.
- **Removing a tile closes the ember.** Whatever path removes the tile (✕, a
  group delete, a plane's `/update`), the tower sends the ember the contract's
  `close` control: it stops if it's still running, then shuts down. Otherwise
  finished embers would keep serving forever and hold their memory. If another
  tile still shows the same URL, nothing is sent. An ember that predates
  `close` just answers 409, and the box meter's card (below) shows what it's
  holding.
- **Messages come back.** Each new entry in the ember's `tell` goes to its
  owner plane (the tile's `owner`, else the ember's own `owner.plane` if its
  `owner.tower` is this tower) as a user turn. It flies now if the plane is
  idle, and is ⏭ queued if it's flying. So a plane can start an ember, end its
  turn, and be woken when the ember finishes. `emTold` records the newest
  message already handled, so a restart doesn't resend.
- `POST /ember {pass, id, action}` steers it (stop | pause | resume | close), and
  `POST /queue {pass, id, text}` is the "queue it or fly it" used for the
  messages.

## 🎙 Dictation

The composer's **🎙 dictate** opens a full-screen view that's already
listening. It's built for talking to a plane from a phone:

- **Rolling chunks.** The phone watches the mic level and closes a chunk at
  each pause (0.8 s by default, 25 s at most). Each chunk is transcribed while
  you keep talking, so the text is ready moments after you stop.
- **Several engines at once.** Every chunk goes to the tower, which runs it
  through several OpenAI transcription models in parallel (whisper-1,
  gpt-4o-mini-transcribe, gpt-4o-transcribe, gpt-transcribe; pick in ⚙). Their
  answers stream back as they finish. The browser's own live recognition is
  shown too, where the phone allows it.
- **A merge with the tarmac's vocabulary.** A small model merges the versions
  into the most likely words, using the owner's name and every plane's id and
  title as its spelling list, so "pr209" and "airport-2" come out the way the
  tarmac writes them. Add your own words in ⚙.
- **Fixing by tapping.** Words the engines disagree on glow; tap one to see
  each engine's alternative. Tap a version to use it whole, or long-press the
  text to edit. In landscape the engines sit side by side.
- **Nothing lost.** Each chunk's audio stays on the phone (IndexedDB) for ↻
  retry until you use or clear it, and the text survives a page reload.
- **↵ use** appends the text to the composer; **⚡ send** also sends it
  (⏭ queued if the plane is flying).

Cost: about $0.02 per minute with all four engines. Audio is sent to OpenAI
and never written to disk on the tower. Needs `OPENAI_API_KEY`.

## The header

- **Usage dials:** per account, one bar per subscription window (5h, 7d, …),
  read from the rate-limit headers of a 1-token probe (polled gently; ↻ probes
  now). The thin bar under each shows how much of the window has elapsed.
- **gpt dial:** the OpenAI (ChatGPT / codex) subscription's windows, read
  passively from the codex CLI's own session logs on the tower's machine
  (`~/.codex/sessions`), never probed: as fresh as the last codex run, and it
  says how old. Each ground crew reports its own machine's newest reading too
  (the newest wins), and a 🪐 gpt plane that hits the limit turns the ring red.
- **Box meter:** the tower machine's RAM, swap, and every ✻ claude process
  on it with its RSS (airport's turns and anything else), pushed every 10 s.
  Each other machine gets a row under it (`box ✻2/2` over `mac ✻5/6`: claudes
  running / turns that machine allows at once, the cap in ⚙), counted by its
  ground crew whenever the tower asks; an offline machine is left out. Claudes
  airport didn't start count too, so the first number can pass the second.
  Hover or tap it for a card that also names the **biggest processes**, by
  folder and script (a plane's own name when the folder is a plane's cwd), so
  "mem 92%" comes with "… · server.js 1.8G".

## Quickstart (single machine, no auth)

```bash
npm install          # just `ws`, for the tower
node server.js       # tower on http://localhost:7800
node daemon.js       # ground crew 'yourhostname' → ws://localhost:7800
```

Open <http://localhost:7800>, hit ＋, pick the airfield, go.

## Multi-machine (the real thing)

**Tower on the always-on box** (a cloud VM):

```bash
# ~/.airport/.env on the box:
#   AIRPORT_PASS=<a good passphrase>
AIRPORT_TLS_CERT=/path/fullchain.pem AIRPORT_TLS_KEY=/path/privkey.pem node server.js
# e.g. inside a screen:  screen -dmS airport-tower node server.js   (env in ~/.airport/.env)
```

**Ground crew on every machine that should run sessions** (the box itself, each
laptop):

```bash
# ~/.airport/.env on each machine:
#   AIRPORT_SERVER=wss://your.box:7800
#   AIRPORT_PASS=<same passphrase>
#   AIRPORT_HOST_NAME=mac            # or box / mac2 / …
#   AIRPORT_ROOTS=~/code:~/src       # optional extra cwd whitelist
node daemon.js
```

Browsers: open `https://your.box:7800` and type the passphrase once, or better,
pair them (below) so the passphrase never has to travel.

### 📱 Pairing devices (instead of sharing the passphrase)

- **⚙ → 📱 add a device** shows a one-use QR code (valid 5 minutes). Scan it with a
  phone, or tap "copy the link instead" and open it in another browser or
  profile. On first use the link's key is swapped for a fresh one that only
  that browser knows, so a photo or copy of the QR is worthless afterwards.
- **⚙ → devices** lists them ("iPhone · Safari", last seen): ✎ rename, ✕ revoke
  (its open connection drops at once). Only a hash of each key is stored, in
  `~/.airport/devices.json`. `tarmac.js pair` prints a QR in a terminal;
  `tarmac.js devices` lists them.
- **Machines still use the passphrase:** a device key can't act as a ground
  crew. Once your browsers are paired, rotate the passphrase to a long random
  one: write it into `.env` on every machine and restart the tower and the
  ground crews. Restart them with `AIRPORT_PASS` unset in their environment
  (`env -u AIRPORT_PASS …`): an inherited env var beats the file, and a turn
  launched by a ground crew inherits its env.
- **Guess limit:** 10 failed logins per address per hour, then that address is
  refused, even with the right passphrase (the tower's own machine is exempt).
  The count lives in the tower's memory, so restarting the tower clears it.
  Mind a ground crew left on a stale passphrase: it retries every few seconds
  and locks its own address out within a minute, so switch every machine at
  once.

### Reboot-proofing

- **Mac laptop:** LaunchAgent — copy
  [deploy/com.airport.daemon.plist](deploy/com.airport.daemon.plist) to
  `~/Library/LaunchAgents/` (fix the paths inside), then
  `launchctl load ~/Library/LaunchAgents/com.airport.daemon.plist`.
  Starts at login, KeepAlive respawns it.
- **Linux box:** systemd units in [deploy/](deploy/) —
  `airport-tower.service` + `airport-daemon.service` (fix paths/user), or
  `@reboot` crontab lines with screens if that's your house style.

## Configuration

Env vars, or `KEY=VALUE` lines in `~/.airport/.env` (env wins):

| var | used by | default | meaning |
|---|---|---|---|
| `AIRPORT_PORT` | tower | `7800` | listen port |
| `AIRPORT_BIND` | tower | `::` *(dual-stack)* | listen address; IPv6+IPv4 by default — set `0.0.0.0` for v4-only. IPv6-only clients (carrier hotspots) also need an AAAA record for the tower's hostname |
| `AIRPORT_PASS` | both | *(unset = open)* | the one passphrase (browsers + daemons) |
| `AIRPORT_TLS_CERT` / `AIRPORT_TLS_KEY` | tower | *(unset = http)* | cert paths; watched + hot-reloaded |
| `AIRPORT_DATA` | tower | `./airport-data.json` | shelf doc persistence |
| `AIRPORT_SERVER` | daemon | `ws://localhost:7800` | tower URL (`http(s)://` also accepted) |
| `AIRPORT_HOST_NAME` | daemon | short hostname | this machine's airfield name |
| `AIRPORT_CLAUDE_BIN` | daemon | `claude` | the CLI |
| `AIRPORT_CODEX_BIN` | daemon | `/opt/homebrew/bin/codex`, `/usr/local/bin/codex` or `codex` | the codex CLI for 🪐 gpt planes |
| `AIRPORT_DEFAULT_MODEL` | daemon | `claude-fable-5` | when a session doesn't say |
| `AIRPORT_SESS_ROOT` | daemon | `~/airport-sessions` | where remapped cwds live |
| `AIRPORT_ROOTS` | daemon | *(none)* | extra cwd whitelist, colon-separated; `/` = allow everything |
| `AIRPORT_MAX_TURNS` | daemon | `2` | concurrent turn cap default; per-airfield override in the UI (⚙), applies live |
| `AIRPORT_TURN_TIMEOUT_MS` | daemon | `0` *(no limit)* | optional per-turn kill switch; ◼ stop is the manual brake |
| `AIRPORT_STATE_DIR` | both | `~/.airport` | `.env`, token state |
| `OPENAI_API_KEY` | tower | *(unset)* | enables 🎙 dictation (and `POST /whisper`) |
| *(file)* `~/.airport/serve.key` | tower | *(made on first start)* | the secret in plane-file URLs, `GET /p/<key>/<plane>/<path>`: an .html a plane writes is served with its images/CSS/links working (the file viewer uses it; ↗ opens it full screen). Read through the plane's ground crew with the explorer's cwd checks; every response is CSP-sandboxed. Delete the file + restart the tower to revoke all links |
| *(folder)* `~/.airport/hangar/` | tower | *(made on first landing)* | the 🛖 hangar: one `<plane id>.json` per landed plane, all of it (mode 600). The files are the truth: `doc.hangar` is rebuilt from them at start |
| *(file)* `~/.airport/brief.md` | tower | *(absent)* | this machine's own notes for the 🧭 briefing (ports in use, memory etiquette, local tools); appended to the generic brief, re-read on change |
| `AIRPORT_QUICK` | tower | `~/.airport/quick.md` | the ⚡ quick plane's file: its settings and system prompt (see *A session's life*); absent = no quick button; re-read on change |
| `AIRPORT_DICTATE_MERGE_MODEL` | tower | `gpt-5.4-nano` | the model that merges the engines' versions of each dictated chunk |
| `AIRPORT_TRANSCRIBE_MODEL` | tower | `gpt-4o-mini-transcribe` | the model behind `POST /whisper` (one-shot transcription). The tarmac's vocabulary (owner + plane ids + titles) rides along as its prompt; on a refusal it retries on `whisper-1` |
| `AIRPORT_OWNER` | tower | *(unset)* | your name, for the 🧭 briefing ("the user" if unset) |
| `AIRPORT_URL` | tarmac.js | `http://localhost:<port>` | the tower's URL (set it when the tower runs TLS on a real hostname) |

## Two-account failover (the subscription-keys feature)

Both machines can hold **two** long-lived Claude subscription OAuth tokens
(`claude setup-token`) in `~/.airport/.env`:

```
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…    # primary account
CLAUDE_CODE_OAUTH_TOKEN_2=sk-ant-oat01-…  # fallback account
```

Every turn uses a **sticky account choice** (`~/.airport/token-state.json`): a
hard-failed turn matching the allowance/auth regex flips accounts, retries
once, and the winner sticks until it fails in turn. NOTE the limit-failure
shape (live-verified in marina): exit code 0, `subtype:"success"`, but
`is_error:true` with result text like "You've reached your … limit" — so
detection keys on a failed turn plus a deliberately broad regex.

A plane can also **pin** an account (`token: 1|2` in its flight plan); a
pinned plane that hits a limit retries that one turn on the other account but
stays pinned. Its tile shows which account it last flew on (`t1`/`t2`).
Switching accounts means a cold cache.

No tokens configured = the machine's ambient `claude` login. `ANTHROPIC_API_KEY`
is always stripped from turn env — airport never bills cash by accident.

## Registering an existing session

A live Claude Code session (VS Code / terminal) can register ITSELF as a plane —
see [REGISTER.md](REGISTER.md). Its transcript stays where it is; airport
mirrors the turns and resumes the same session id on the next ⚡.

## Security (be loud about this)

The tower is a URL that can **type into Claude sessions running with full
permissions on your machines** — remote code execution as a feature. If it
leaves localhost:

1. Set a strong `AIRPORT_PASS` (it gates browsers, daemons, and every mutating
   HTTP endpoint). Rotate by changing it everywhere.
2. Run TLS (the tower supports it natively, certs hot-reload).
3. New-session cwds are whitelisted per machine (`AIRPORT_ROOTS` + the session
   root); anything else remaps into `AIRPORT_SESS_ROOT`. Don't whitelist `~`.
4. Turns run `--permission-mode dontAsk` with an explicit `--allowedTools`
   list (per-session editable) — mind what you allow.

## Protocol (for tinkering)

WS to the tower: `{type:"auth", role:"browser"|"host", pass, host?, info?}` →
`{type:"doc"}` then `{type:"delta"}` stream.
**Lite browsers** (the page): auth with `lite: true, open: [ids]` and the doc
leaves out the boxes of every plane not in `open` (13 MB → ~100 KB here),
except user boxes that are pending (⏭ counts) or under 15 min old (the outbox
check). `{type:"open", ids}` → `{type:"opened", id, delta}` brings a plane's
whole `messages` as a versioned shelf patch; an opened plane then stays live
for that socket. Deltas are filtered per socket to match: boxes of unopened
planes are dropped, and the kept ones are always sent whole with their
versions. A browser that doesn't ask (an older page, icon watch) and every
ground crew get the full doc and every delta. Writers send
`{type:"update", patch}` (unversioned; the tower is the single merge point).
Browsers: `run` / `queue` / `pump` / `interrupt` / `addbox` / `fs` / `term` / `ember` /
`ctxtrim {op: plan|apply|undo, frac}` / `hangar {op: land|back|drop, ids}`.
Daemons: `addbox` / `run-done` / `fs-res` / `ctxtrim-res`. HTTP (curl-able, all POSTs take
`pass`): `POST /update`, `POST /run {id, text?}` (`{ok, queued, why}` = it waits for
its airfield and flies by itself: don't send it again), `POST /pump {id}`,
`POST /wake {id}`, `POST /queue {id, text}`, `POST /ember {id, action}`,
`POST /hangar {op, ids}`, `POST /icon`, `POST /whisper`, `GET /dictate/vocab`, `POST /dictate/chunk`
(audio → NDJSON, one line per engine), `POST /dictate/merge`; `GET /doc` (all of it;
`?lite=1&open=<id>,…` = the lite doc, as `tarmac.js show` uses), `GET /health`,
`GET /icon/<id>.png`.

The doc:

```js
{ pageVersion, hosts: { mac: { online, lastSeen, roots, sessRoot, defaultModel, … } },
  hangar: { "<id>": { title, emoji, iconV, host, cwd, at, flying } },   // 🛖 landed planes (the rest is in their files); flying: its turn hasn't ended yet
  sessions: { "<id>": {
    kind,                       // absent = claude session; "note" = a 📝 text file (only title/emoji/x/y/text/editedAt apply);
                                //   "ember" = a 🔥 ember tile (title/emoji/x/y/url/owner/em/emTold)
                                //   "tarmac" = a ▦ tarmac to park tiles on (title/x/y/folder/lead)
    url, owner, emTold,         // 🔥 ember: its base URL (#k=key) · the plane its tells go to · newest tell handled
    frame,                      // 🔥 ember: true = the tile shows a live iframe of the ember's page instead of its picture
    em,                         // 🔥 ember summary, stamped by the tower: {status, title, emoji, done, total, msg,
                                //   started, ended, error, usd, budget, controls:"stop,pause,…", stalled, conn}
    text, editedAt,             // 📝 note content + last-edit stamp
    title, emoji, host, cwd, model, systemPrompt, systemMode, tools,   // the params
    x, y,                       // fractions of the square it's parked on
    folder,                     // the ▦ tarmac it's parked on (any kind of tile); absent, gone or looping = the airport itself
    parent, lead,               // the plane that made this plane · ▦ tarmac: the plane that made what's on it
    noTarmac,                   // this plane's own ▦ tarmac was removed by hand: tarmac.js won't make another
    indent,                     // current detour depth — new boxes get depth stamped from this
    state, running, startedAt,  // ready | processing | offline
    turnSeen, doneTurns,        // replay guards for detached turns: "turn#n" of the newest box taken · the last 4 landed turn ids
    runId, runBoxKeys, stopOnReturn, // the current run's id + the boxes it carries · ◼ while its crew was away: interrupt that run when it's back
    claudeSessionId, sidHost, dirty,
    sidRunner,                  // "codex" = claudeSessionId is a codex thread (a 🪐 gpt plane's); absent = a claude transcript
    trim,                       // pending ✂ tail-trim: {text: first zapped turn's prompt}
    ctxTrim, ctxEst, ctxTrimming, // ✂ auto-trim: the last trim, undoable until a turn runs {at, backup, size, mtimeMs, before, keys…}
                                //   · totalTokens is an estimate · a trim is in progress
    seenAt, markedUnread,       // last opened · ✉ marked unread by hand (cleared when next opened)
    lastRunEndedAt, hotUntil, turns, lastCost, lastMs, costTotal, totalTokens, lastError,
    token, lastToken,           // pinned account (1|2, absent = sticky failover) · the one it last flew on
    queueWait,                  // why a ⏭ queue is waiting / held
    board, boardAt, boardBy,    // 📋 the whiteboard: its markdown · last changed · by "plane" or "user"
    boardTold, boardWas,        // when the plane last saw it (older than a change of yours = your next message carries a note;
                                //   set at all = the page shows the whiteboard even when it's empty)
                                //   · the whiteboard as the last turn took off (lines that differ get a dot)
    pumpText,                   // ⛽ pump message (absent = not a pump plane)
    wakeEvery, wakeText, wakeGate, lastWakeAt, wakeWait, wakeArmed,   // ⏰ timer (wakeArmed = the interval its clock was started for)
    iconV,                      // 🖼 icon version (cache-buster)
    messages: { m000001: { role, text, ts, synced, stats, depth, trimmed, board } },   // board: a 📋 note from the tower · trimmed = "✂ removed" etc.
} } }
```

## Known edges

- Transcript synthesis uses Claude Code's **internal** jsonl format
  ([SYNTHETIC.md](SYNTHETIC.md)) — a CLI update can break it; re-verify on
  upgrades (last verified 2.1.198–2.1.207). ✂ auto-trim edits the same
  format in place (last verified 2.1.302).
- The monaco editor and the terminal's xterm.js load from CDNs (needs internet
  in the browser). xterm is fetched + eval'd with `define` shadowed so its UMD
  build doesn't register into monaco's AMD loader.
- One daemon per machine name; a second connection with the same name
  supersedes the first.
- **Tower restarts and network blips don't lose turns.** While the tower is
  unreachable, a daemon queues its boxes and run-done messages in an outbox,
  and on reconnect it reports which turns are still flying.
- **A machine that sleeps or drops off mid-turn doesn't lose the turn.** The
  tower never gives up on a silent daemon's running planes: they stay flying
  (shown offline), with one ⏸ note after 90 s. Messages sent meanwhile ⏭ queue,
  as for any flying plane. When the daemon is back and reports the turn still
  flying, the plane carries on (even if the tower had marked it landed), and
  the queue goes when it lands. ◼ while the daemon is away lands the plane on
  the tower at once; if the turn turns out to be still flying when the daemon
  is back, the tower interrupts it then (its output still lands). The tower
  likewise interrupts a turn left flying on a machine the plane has since moved
  away from. Every run carries a run id and the keys of the boxes it sends
  (`runId`, echoed in run-done), so a run-done marks exactly its own run's
  boxes, and one from an earlier run lands only those. If a daemon is asked to
  fly a plane it's still flying, it answers `run-busy` (not a failed run-done):
  the tower marks the plane flying again and turns the message into ⏭ queued.
- **Daemon restarts don't lose turns either** (kill, crash, `launchctl
  kickstart -k`, a deploy). Each turn runs under `runner.js`, started detached
  (its own session and process group), which writes the CLI's output to
  `~/.airport/turns/<turn id>/out.jsonl` and its exit status to `exit.json`
  (with `meta.json`: the plane, the run's command and settings; `err.log`;
  `stopped` after ◼). The daemon tails that file. A new daemon scans the
  folder, re-reads each turn from the top, and keeps tailing the ones still
  flying, or lands the ones that ended while no daemon was up (account
  failover included), then reports them as flying / pendingDone like the
  outbox does. Replays can't duplicate anything: each of a turn's boxes
  carries `{turn, n}` and the tower drops the n's it already has
  (`turnSeen`), and run-done carries the turn id, so the tower ignores a
  repeat (`doneTurns`) and sends `run-done-ack`, which deletes the folder.
  Folders that never get an ack (an older tower) go after a day, or oldest
  first past 1 GB. ◼ signals the runner's process group (plus everything below
  it). Deploy a tower change before a daemon change that relies on it.
- No remirror endpoint yet (corral had one): if a registered session keeps
  talking outside airport, the mirror falls behind — re-register to catch up.

## License

MIT, see [LICENSE](LICENSE).
