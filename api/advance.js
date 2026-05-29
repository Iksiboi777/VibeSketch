/* ============================================================================
 * VibeSketch — api/advance.js  (Vercel Edge Function)
 * ----------------------------------------------------------------------------
 * SECURE round state machine. Rotates the drawer by draw_order, increments the
 * round on wrap, finishes the game past the last round, and offers fresh word
 * options — all server-side with the SERVICE ROLE key.
 *
 *   POST { roomId } -> { finished, drawer_id?, current_round? }
 *
 * Dependency-light: raw fetch against Supabase PostgREST (no bundling needed).
 *
 * Env vars (Vercel project settings):
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY
 * ========================================================================== */

export const config = { runtime: 'edge' };

const ROUND_SECONDS = 60;
const NUM_WORD_OPTIONS = 3;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

const FALLBACK_WORDS = [
  'cat', 'dog', 'house', 'tree', 'car', 'sun', 'fish', 'star', 'book', 'apple',
  'boat', 'pizza', 'robot', 'flower', 'guitar', 'rocket', 'ghost', 'crown'
];

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...CORS }
  });
}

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

async function loadWords(reqUrl) {
  try {
    const origin = new URL(reqUrl).origin;
    const r = await fetch(origin + '/words.json');
    const data = await r.json();
    if (data && Array.isArray(data.words) && data.words.length) return data.words;
  } catch (e) { /* fall through */ }
  return FALLBACK_WORDS;
}

function pickOptions(words) {
  const pool = words.slice();
  const out = [];
  for (let i = 0; i < NUM_WORD_OPTIONS && pool.length; i++) {
    const idx = Math.floor(Math.random() * pool.length);
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

function roundEndIso() {
  return new Date(Date.now() + ROUND_SECONDS * 1000).toISOString();
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'server missing SUPABASE_URL / SUPABASE_SERVICE_KEY' }, 500);
  }

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'invalid json' }, 400); }
  const { roomId } = body || {};
  if (!roomId) return json({ error: 'roomId required' }, 400);

  // Load room state.
  const roomRes = await rest(
    'rooms?id=eq.' + encodeURIComponent(roomId) +
    '&select=current_round,total_rounds,drawer_order');
  const rooms = await roomRes.json();
  if (!Array.isArray(rooms) || !rooms.length) return json({ error: 'room not found' }, 404);
  const room = rooms[0];

  // Ordered players for rotation.
  const pRes = await rest(
    'players?room_id=eq.' + encodeURIComponent(roomId) +
    '&select=id,draw_order&order=draw_order.asc');
  const players = await pRes.json();
  if (!Array.isArray(players) || !players.length) return json({ error: 'no players' }, 400);

  // Step to the next drawer.
  let curIdx = players.findIndex(function (p) { return p.draw_order === room.drawer_order; });
  if (curIdx < 0) curIdx = 0;
  const nextIdx = (curIdx + 1) % players.length;
  const wrapped = nextIdx === 0;
  const nextRound = room.current_round + (wrapped ? 1 : 0);

  // Reset guess flags for the new turn.
  await rest('players?room_id=eq.' + encodeURIComponent(roomId), {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ has_guessed: false })
  });

  // Game over?
  if (wrapped && nextRound > room.total_rounds) {
    await rest('rooms?id=eq.' + encodeURIComponent(roomId), {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'finished', current_word: null, round_end_at: null })
    });
    return json({ finished: true });
  }

  // Set up the next drawer + fresh options.
  const words = await loadWords(req.url);
  const options = pickOptions(words);
  const nextDrawer = players[nextIdx];

  await rest('rooms?id=eq.' + encodeURIComponent(roomId), {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      status: 'drawing',
      current_round: nextRound,
      current_drawer: nextDrawer.id,
      drawer_order: nextDrawer.draw_order,
      word_options: options,
      current_word: null,
      round_end_at: roundEndIso()
    })
  });

  return json({ finished: false, drawer_id: nextDrawer.id, current_round: nextRound });
}
