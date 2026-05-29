# VibeSketch — Draw & Guess

VibeSketch is a real-time, multiplayer draw-and-guess party game (a Skribbl-style game) that runs entirely in the browser. One player is the drawer and sketches a secret word on a shared canvas; everyone else races to guess it in the chat. Strokes stream live to all players, correct guesses score points on a speed curve, and turns rotate until every player has drawn across the configured number of rounds. No accounts, no installs — create a room, share a 6-character code, and play.

## Tech stack

- **Frontend:** Vanilla JavaScript + HTML5 Canvas. No framework, no build step.
- **Realtime + Database:** [Supabase](https://supabase.com) — Postgres for room/player/message state, Realtime **broadcast** for ephemeral canvas strokes, and Realtime **postgres_changes** for shared game state.
- **Hosting:** [Vercel](https://vercel.com) — static asset hosting plus optional Edge Functions for secure server-side guess validation.
- **Config:** `window.VS_CONFIG = { url, anonKey }`, defined in `config.js` (gitignored; copied from `config.example.js`).

## Architecture

```
                         ┌─────────────────────────────────────────────┐
                         │                  Vercel                      │
                         │                                              │
   ┌──────────┐  HTTPS   │   Static assets                              │
   │ Browser  │◄────────►│   index.html, styles.css,                    │
   │  (Tab A) │          │   config.js, supabase.js, canvas.js, app.js  │
   └────┬─────┘          │                                              │
        │                │   Edge Functions (optional, runtime 'edge')  │
        │                │   /api/guess   → api/guess.js                 │
        │                │   /api/advance → api/advance.js              │
        │                └───────────────────┬──────────────────────────┘
        │  WebSocket                          │ service-role key
        │  (Realtime)                         │ (server-side only)
        ▼                                     ▼
   ┌─────────────────────────────────────────────────────────────────┐
   │                          Supabase                                 │
   │                                                                   │
   │  Realtime broadcast  ──  strokes {x0,y0,x1,y1,color,size} (0..1)  │
   │  Realtime postgres_changes ── rooms / players / messages          │
   │  Postgres tables ── rooms, players, messages   (RLS: anon perms)  │
   └─────────────────────────────────────────────────────────────────┘
        ▲
        │  WebSocket (same room channel)
   ┌────┴─────┐
   │ Browser  │
   │  (Tab B) │
   └──────────┘
```

- **Strokes** travel over Realtime **broadcast** (ephemeral, never written to the DB) so drawing feels instant. Coordinates are normalized `0..1` so they render correctly on any canvas size.
- **Game state** (room status, scores, chat, round timer) lives in Postgres and is followed over **postgres_changes**, so it survives reload and stays consistent.
- **Guess validation** can run client-side (local dev) or, on Vercel, in an Edge Function that holds the Supabase service-role key — so the secret word never has to be trusted from the client.

## Run locally

There is no Node/build step. Serve the `vibesketch/` folder as static files with any static server. Using Python:

```bash
cd vibesketch
python -m http.server 8000
```

Then open <http://localhost:8000>.

> Edge Functions (`api/guess.js`, `api/advance.js`) only run on Vercel. In local mode the app falls back to a **client-side word compare** for guesses. This is fine for development; the secure server-side path is exercised once deployed.

You still need a Supabase project and a `config.js` (see below) for realtime/multiplayer to work locally.

## Setup Supabase

1. Create a project at <https://supabase.com>.
2. Open the **SQL editor** and paste the entire contents of `schema.sql`, then **Run**. This creates the `rooms`, `players`, and `messages` tables, RLS policies, and adds the tables to the realtime publication.
3. Go to **Settings → API** and copy your **Project URL** and **anon public** key.
4. Copy the config template and fill it in:
   ```bash
   cp config.example.js config.js
   ```
   Then edit `config.js`:
   ```js
   window.VS_CONFIG = {
     url: "https://YOUR-PROJECT.supabase.co",
     anonKey: "YOUR-SUPABASE-ANON-KEY"
   };
   ```
5. Confirm **Realtime is enabled** for the three tables. `schema.sql` already runs `alter publication supabase_realtime add table ...` for `rooms`, `players`, and `messages`; you can verify under **Database → Replication / Publications**.

## Deploy to Vercel

1. Push this repository to GitHub.
2. In Vercel, **Add New → Project** and import the GitHub repo.
3. Set **Root Directory** to `vibesketch` (the app lives in a subfolder).
4. Under **Settings → Environment Variables**, add (used by the Edge Functions):
   - `SUPABASE_URL` — your Project URL.
   - `SUPABASE_SERVICE_KEY` — the **service_role** key from **Settings → API**. This is secret; it is only ever read server-side inside the Edge Functions.
5. **Deploy.**

> **About `config.js` in production:** the browser still needs `window.VS_CONFIG`. Because `config.js` is gitignored, it will not be in the deployed build by default. For a hackathon it is acceptable to commit a public `config.js` containing the **anon** key — the anon key is public by design and access is guarded by RLS. (Alternatively, inject `window.VS_CONFIG` another way at load time.) Never commit the service-role key.

No build command or output directory is needed — `vercel.json` configures clean URLs, routes `/api/guess` and `/api/advance` to the edge functions, and applies permissive CORS headers on `/api/*`.

## How to play

1. **Enter a name** on the lobby screen.
2. **Create Room** → you get a **6-character room code** and become the host. Use **Copy code** and share it.
3. Friends open the same URL, enter a name, type the code, and **Join**. They appear in the lobby player list.
4. The host clicks **Start Game**.
5. Each turn, the **drawer** picks one of 3 offered words and sketches it; everyone else **types guesses** in the chat. The word shows as blanks (`_ _ _ _`) to guessers and as the real word to the drawer.
6. **Scoring:** correct guessers earn points (earlier guesses score more); the drawer earns points when others guess correctly. Turns rotate so everyone draws.
7. After all rounds, the **Game Over** leaderboard shows final standings. Play again or start a new room.

## Hackathon requirements demonstrated

| Requirement | Where / How it's demonstrated |
|-------------|-------------------------------|
| **CLAUDE.md** | Project `CLAUDE.md` system directive (tech stack, sprint workflow, state-tracking rules) governed the whole build. |
| **Subagents** | Three specialized subagents ran **in parallel**: **Canvas** (frontend: index.html, canvas.js, app.js, styles.css), **Supabot** (backend: supabase.js, schema.sql, words.json, api/*), **Deploy** (this DevOps agent: vercel.json, config.example.js, README, skills). |
| **Agent Skills** | Three reusable `SKILL.md` docs under `.claude/skills/`: `supabase-realtime`, `canvas-drawing`, `vercel-deploy`. |
| **MCPs** | **Playwright MCP** (browser smoke-testing two tabs) and **Supabase MCP** (schema/project ops) were planned for verification; this environment had no MCP servers, so the equivalent steps are documented as manual runbook actions. |
| **Agent Teams** | Coordinated team of agents with disjoint file ownership coding against a frozen `window.VS` integration contract, orchestrated as a single parallel block. |
| **Supabase** | Postgres tables + RLS, Realtime broadcast (strokes) and postgres_changes (game state). See `schema.sql`. |
| **Vercel** | Static + Edge Function hosting configured in `vercel.json`; env vars `SUPABASE_URL` + `SUPABASE_SERVICE_KEY`. |
| **program.md** | Live project-state tracker (status, task board, integration contract, milestones), maintained by the orchestrator. |
| **SDD (plan.md)** | Spec-driven development plan in `plan.md` drove the task breakdown before any code was written. |
