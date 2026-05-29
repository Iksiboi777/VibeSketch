# VibeSketch — Program State

## Status: INTEGRATION COMPLETE — awaiting user's Supabase project + deploy
## Last updated: 2026-05-29 (post-integration)
## Vercel URL: [pending — user connects GitHub→Vercel, Root Directory = vibesketch]
## Supabase project: [pending — user creates, runs schema.sql, fills config.js]

---

## Execution Model
Single **30-minute parallel block**. Three background subagents (Canvas, Supabot, Deploy)
run **simultaneously**, each owning a disjoint set of files, all coding against the frozen
`window.VS` integration contract below. Orchestrator is the **single writer of this file**.

## Agent Roster & File Ownership
| Agent | Role | Owns (writes only these) |
|-------|------|--------------------------|
| Canvas | Frontend | `index.html`, `canvas.js`, `app.js`, `styles.css` |
| Supabot | Backend | `supabase.js`, `words.json`, `schema.sql`, `api/guess.js`, `api/advance.js` |
| Deploy | DevOps | `vercel.json`, `config.example.js`, `README.md`, `.claude/skills/**` |

## Task Board
| ID | Owner | Task | Status |
|----|-------|------|--------|
| C1 | Canvas | 3 screens (Lobby/Game/Leaderboard) in index.html | DISPATCHED |
| C2 | Canvas | Drawing engine (mouse+touch, color, brush, clear) | DISPATCHED |
| C3 | Canvas | Chat box + masked word display + timer + scoreboard | DISPATCHED |
| C4 | Canvas | VS.* stubs + onState/onPlayers wiring in app.js | DISPATCHED |
| S1 | Supabot | schema.sql (rooms/players/messages + RLS + realtime) | DISPATCHED |
| S2 | Supabot | supabase.js — all VS.* contract fns | DISPATCHED |
| S3 | Supabot | Realtime: broadcast strokes + postgres_changes | DISPATCHED |
| S4 | Supabot | Round state machine, word pick, scoring formula | DISPATCHED |
| S5 | Supabot | api/guess.js + api/advance.js edge functions | DISPATCHED |
| S6 | Supabot | words.json (200+ words) | DISPATCHED |
| D1 | Deploy | vercel.json (static + edge routing) | DISPATCHED |
| D2 | Deploy | config.example.js | DISPATCHED |
| D3 | Deploy | 3 SKILL.md docs | DISPATCHED |
| D4 | Deploy | README.md full setup/deploy runbook | DISPATCHED |

## Completed Milestones
- [x] Canvas screens + drawing engine (index.html, canvas.js, app.js, styles.css)
- [x] Supabase schema + supabase.js contract impl (all 10 VS.* fns + 2 helpers)
- [x] Realtime stroke broadcast wired (broadcast 'stroke', self:false)
- [x] Deploy config + 3 skills + README (vercel.json, config.example.js, .gitignore)
- [x] Integrated: script load order verified; word-choice + initial-snapshot bridges added
- [ ] Full round playable — needs live Supabase project (user step)
- [ ] Leaderboard working — code present; verify on live data
- [ ] Smoke-tested (2 tabs, stroke sync + scoring) — needs live deploy

## Integration Notes (orchestrator)
- **Contract drift resolved:** Canvas reads globals `window.VS_WORD_CHOICES` /
  `window.VS_CURRENT_WORD`; Supabot shipped async getters instead. Bridged inside
  supabase.js `subscribeToRoom` via a shared `emitState(r)` that sets those globals
  for the active drawer only (real word never enters the onState payload).
- **Initial snapshot added:** on `SUBSCRIBED`, supabase.js now pushes current players
  + room state, so the lobby list and join-in-progress populate immediately.
- **Clear sentinel verified:** Canvas broadcasts `{clear:true}`; supabase.js relays
  payload opaquely; app.js `onStroke→renderStroke` honors it. End-to-end OK.
- **VS_ROOM_ID handoff verified:** app.js sets it on create/join; canvas.js reads it
  for broadcastStroke.
- **Validated:** words.json (314 words) parses; vercel.json parses; config.example.js
  matches `window.VS_CONFIG` shape.
- **Skills:** the 3 SKILL.md files were written by the orchestrator — background
  subagents were permission-denied on the `.claude/` subtree; the orchestrator is not.
- **submitGuess** defaults to client-side compare (USE_EDGE_FUNCTIONS=false). Flip to
  true + set EDGE_BASE to route through the secure edge functions.

## Integration Contract — `window.VS`
Global namespace, attached by `supabase.js`. Canvas stubs these until integration.

### Supabot provides
- `VS.init()` — reads `window.VS_CONFIG = {url, anonKey}`, creates client.
- `VS.createRoom(username) -> {roomId, code, playerId}` — host creates + auto-joins.
- `VS.joinRoom(code, username) -> {roomId, playerId}`
- `VS.startGame(roomId)` — host transitions lobby → drawing.
- `VS.subscribeToRoom(roomId, playerId, handlers)` — see handlers below.
- `VS.broadcastStroke(roomId, stroke)` — drawer pushes a stroke (broadcast, no DB write).
- `VS.submitGuess(roomId, playerId, text) -> {correct}`
- `VS.chooseWord(roomId, word)` — drawer picks 1 of 3 offered words.
- `VS.advanceRound(roomId)` — advance turn/round or finish game.
- `VS.leaveRoom(roomId, playerId)`

### Canvas provides
- `VS.renderStroke(stroke)` — render an incoming stroke onto the canvas.
- `VS.clearCanvas()` — wipe the local canvas.

### Data shapes
- **stroke:** `{ x0, y0, x1, y1, color, size }` — x/y normalized `0..1` (resolution-independent).
- **handlers (subscribeToRoom):**
  - `onStroke(stroke)` → route to `VS.renderStroke`
  - `onMessage({ username, content, is_correct })`
  - `onState({ status, current_round, total_rounds, round_end_at, drawer_id, word_masked })`
  - `onPlayers([{ id, username, score, has_guessed, is_online }])`

### index.html load order (Canvas writes; integration verifies)
```html
<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
<script src="config.js"></script>      <!-- window.VS_CONFIG (user-created from config.example.js) -->
<script src="supabase.js"></script>    <!-- defines window.VS backend fns + calls VS.init() -->
<script src="canvas.js"></script>      <!-- defines VS.renderStroke / VS.clearCanvas -->
<script src="app.js"></script>         <!-- UI glue, screen routing, event handlers -->
```

## Blockers
*(Orchestrator records agent-reported blockers here.)*

## Notes / Decisions
- No Node/npm/Vercel CLI and no MCPs in this environment → agents emit code + SQL + docs;
  user performs Supabase project creation, schema apply, and Vercel connect manually (README).
- Anon key is public-safe by design; security enforced via RLS + edge-function word validation.
- `config.js` is gitignored; `config.example.js` is the committed template.
