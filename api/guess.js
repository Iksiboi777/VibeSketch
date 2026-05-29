/* ============================================================================
 * VibeSketch — api/guess.js  (Vercel Edge Function)
 * ----------------------------------------------------------------------------
 * SECURE guess path. Validates the guess server-side using the Supabase
 * SERVICE ROLE key so rooms.current_word is never trusted from the client.
 *
 *   POST { roomId, playerId, text } -> { correct, points }
 *
 * Dependency-light: uses raw fetch against the Supabase PostgREST REST API
 * (no npm install / no bundling needed on the edge).
 *
 * Env vars (set in Vercel project settings):
 *   SUPABASE_URL          e.g. https://xxxx.supabase.co
 *   SUPABASE_SERVICE_KEY  service-role key (NEVER expose to the browser)
 * ========================================================================== */

export const config = { runtime: 'edge' };

const ROUND_SECONDS = 60;
const DRAWER_BONUS = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...CORS }
  });
}

// --- thin PostgREST helpers --------------------------------------------------
function rest(path, init) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  init = init || {};
  init.headers = {
    apikey: key,
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    ...(init.headers || {})
  };
  return fetch(base + '/rest/v1/' + path, init);
}

function scoreFor(roundEndAt) {
  const ms = roundEndAt ? (new Date(roundEndAt).getTime() - Date.now()) : 0;
  const remaining = Math.max(0, ms / 1000);
  return Math.max(10, Math.round(100 * remaining / ROUND_SECONDS));
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'server missing SUPABASE_URL / SUPABASE_SERVICE_KEY' }, 500);
  }

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
  const { roomId, playerId, text } = body || {};
  if (!roomId || !playerId || typeof text !== 'string') {
    return json({ error: 'roomId, playerId, text required' }, 400);
  }

  // 1. Load the room (server-side; client never had to send the word).
  const roomRes = await rest(
    'rooms?id=eq.' + encodeURIComponent(roomId) +
    '&select=current_word,round_end_at,current_drawer'
  );
  const rooms = await roomRes.json();
  if (!Array.isArray(rooms) || !rooms.length) return json({ error: 'room not found' }, 404);
  const room = rooms[0];

  const guess = String(text).trim().toLowerCase();
  const target = (room.current_word || '').trim().toLowerCase();
  const correct = !!target && guess === target;

  // 2. Record the chat message (drives realtime onMessage for everyone).
  await rest('messages', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      room_id: roomId, player_id: playerId, content: text, is_correct: correct
    })
  });

  let points = 0;
  if (correct) {
    points = scoreFor(room.round_end_at);

    // 3. Award guesser (read score, then add) + mark has_guessed.
    const meRes = await rest(
      'players?id=eq.' + encodeURIComponent(playerId) + '&select=score');
    const me = (await meRes.json())[0] || { score: 0 };
    await rest('players?id=eq.' + encodeURIComponent(playerId), {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ score: (me.score || 0) + points, has_guessed: true })
    });

    // 4. Drawer bonus per correct guesser.
    if (room.current_drawer) {
      const dRes = await rest(
        'players?id=eq.' + encodeURIComponent(room.current_drawer) + '&select=score');
      const drawer = (await dRes.json())[0];
      if (drawer) {
        await rest('players?id=eq.' + encodeURIComponent(room.current_drawer), {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ score: (drawer.score || 0) + DRAWER_BONUS })
        });
      }
    }

    // 5. If all non-drawers have guessed, advance the round (delegate to advance).
    const pendRes = await rest(
      'players?room_id=eq.' + encodeURIComponent(roomId) +
      '&has_guessed=eq.false' +
      '&id=neq.' + encodeURIComponent(room.current_drawer) +
      '&select=id');
    const pending = await pendRes.json();
    if (Array.isArray(pending) && pending.length === 0) {
      const origin = new URL(req.url).origin;
      try {
        await fetch(origin + '/api/advance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: roomId })
        });
      } catch (e) { /* best-effort; client may also call advance */ }
    }
  }

  return json({ correct: correct, points: points });
}
