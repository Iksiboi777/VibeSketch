---
name: vercel-deploy
description: Deploy a no-build static site plus Edge Functions to Vercel — vercel.json structure, serving a subfolder app via Root Directory, env vars, CORS, and the edge runtime gotchas.
---

# Vercel Deploy — static site + Edge Functions (no build step)

For a vanilla-JS app (HTML/JS/CSS + `api/*.js`), Vercel needs **no build**. Zero-config serves all static assets and auto-detects `api/*.js` as functions.

## 1. App lives in a subfolder? Set Root Directory.

If the deployable app is `repo/vibesketch/` (not the repo root), in the Vercel dashboard set **Settings → General → Root Directory = `vibesketch`**. Vercel then treats that folder as the project root; `api/` must be directly under it.

## 2. vercel.json (minimal, correct)

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "cleanUrls": true,
  "rewrites": [
    { "source": "/api/guess",   "destination": "/api/guess.js" },
    { "source": "/api/advance", "destination": "/api/advance.js" }
  ],
  "headers": [
    { "source": "/api/(.*)", "headers": [
      { "key": "Access-Control-Allow-Origin",  "value": "*" },
      { "key": "Access-Control-Allow-Methods", "value": "GET,POST,OPTIONS" },
      { "key": "Access-Control-Allow-Headers", "value": "Content-Type, Authorization" }
    ]}
  ]
}
```
No `builds`/`functions`/`outputDirectory` needed — there's no build. Don't add them or you'll opt out of zero-config static serving.

## 3. Edge Function shape

```js
export const config = { runtime: 'edge' };
export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
  const body = await req.json();
  // ...use process.env.SUPABASE_URL / SUPABASE_SERVICE_KEY...
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
  });
}
```

## 4. Env vars

**Settings → Environment Variables** (Production + Preview):
- `SUPABASE_URL` — project URL
- `SUPABASE_SERVICE_KEY` — service-role key (server-only; NEVER ship to the client)

The client-side anon key lives in `config.js`/`window.VS_CONFIG` — public by design, guarded by RLS.

## Gotchas

- **No `node_modules` on edge.** Avoid bundling: call Supabase via raw `fetch` against PostgREST, or import from an ESM CDN URL the edge runtime accepts. Don't `require('@supabase/...')` without a build.
- **Preflight:** handle `OPTIONS` in the function *and* set CORS headers in `vercel.json`.
- **Static config in prod:** for a hackathon it's acceptable to commit a public `config.js` with the anon key (RLS-guarded). Otherwise inject it at deploy time.
- **Local dev has no edge runtime.** `python -m http.server` serves statics only; `/api/*` won't run locally — fall back to the client-side code path when testing locally.
