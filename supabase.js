/* ============================================================================
 * VibeSketch — supabase.js  (browser, vanilla, no build step)
 * ----------------------------------------------------------------------------
 * Runs in the browser. Uses the global `supabase` object from the CDN script
 * (@supabase/supabase-js@2). Reads credentials from window.VS_CONFIG.
 * Attaches everything to window.VS. No imports/exports.
 *
 * SECURITY TRADEOFF (hackathon, no-auth):
 *   RLS anon policies are fully permissive, so rooms.current_word is technically
 *   readable by any client. We mask the word by default in onState (word_masked)
 *   and only reveal the real word to the active drawer (VS.getCurrentWord). The
 *   SECURE alternative is the Vercel edge functions (api/guess.js, api/advance.js)
 *   which validate server-side with the service-role key. Flip USE_EDGE_FUNCTIONS
 *   to true (and set EDGE_BASE) to route guess/advance through them instead of
 *   the client-side compare. Default is client-side compare for zero-config demo.
 * ========================================================================== */

(function () {
  'use strict';

  window.VS = window.VS || {};

  // ----- Constants ---------------------------------------------------------
  const ROUND_SECONDS = 60;        // time per drawing turn
  const NUM_WORD_OPTIONS = 3;      // choices offered to the drawer
  const DRAWER_BONUS = 5;          // points to drawer per correct guesser

  // Toggle to route guess/advance through the secure edge functions instead of
  // doing the comparison/state-machine on the client. EDGE_BASE = '' means
  // same-origin (Vercel) "/api/...". Default OFF for a zero-backend-deploy demo.
  const USE_EDGE_FUNCTIONS = false;
  const EDGE_BASE = '';            // e.g. 'https://your-app.vercel.app'

  // ----- Module-scope state ------------------------------------------------
  let client = null;               // supabase client
  let WORDS = [];                  // word bank loaded from words.json
  let channel = null;              // active realtime channel for the room

  // ============================================================================
  // INIT
  // ============================================================================
  VS.init = function () {
    if (!window.VS_CONFIG || !window.VS_CONFIG.url || !window.VS_CONFIG.anonKey) {
      console.error('[VS] window.VS_CONFIG missing or incomplete. ' +
        'Copy config.example.js to config.js and fill in {url, anonKey}.');
      return;
    }
    if (typeof supabase === 'undefined' || !supabase.createClient) {
      console.error('[VS] global `supabase` (CDN @supabase/supabase-js@2) not found. ' +
        'Check the <script> load order in index.html.');
      return;
    }
    const { createClient } = supabase;
    client = createClient(window.VS_CONFIG.url, window.VS_CONFIG.anonKey);

    // Load the word bank (best-effort; falls back to a tiny built-in list).
    fetch('words.json')
      .then(function (r) { return r.json(); })
      .then(function (data) { WORDS = (data && data.words) || []; })
      .catch(function (e) {
        console.error('[VS] could not load words.json, using fallback list.', e);
        WORDS = ['cat', 'house', 'tree', 'car', 'sun', 'fish', 'star', 'book'];
      });
  };

  // ----- internal helpers --------------------------------------------------
  function requireClient() {
    if (!client) throw new Error('[VS] client not initialized — call VS.init() first.');
    return client;
  }

  function randomCode() {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let s = '';
    for (let i = 0; i < 6; i++) {
      s += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    return s;
  }

  function pickWordOptions() {
    if (!WORDS.length) return ['cat', 'house', 'tree'];
    const pool = WORDS.slice();
    const out = [];
    for (let i = 0; i < NUM_WORD_OPTIONS && pool.length; i++) {
      const idx = Math.floor(Math.random() * pool.length);
      out.push(pool.splice(idx, 1)[0]);
    }
    return out;
  }

  // Mask a word as underscores grouped by word: "fire truck" -> "_ _ _ _ | _ _ _ _ _"
  // For our single-word bank this is just "_ _ _" with one space between letters.
  function maskWord(word) {
    if (!word) return '';
    return word
      .split(' ')
      .map(function (part) {
        return part.split('').map(function () { return '_'; }).join(' ');
      })
      .join('   '); // 3 spaces between separate words
  }

  function roundEndIso() {
    return new Date(Date.now() + ROUND_SECONDS * 1000).toISOString();
  }

  function remainingSeconds(roundEndAt) {
    if (!roundEndAt) return 0;
    const ms = new Date(roundEndAt).getTime() - Date.now();
    return Math.max(0, ms / 1000);
  }

  function scoreFor(roundEndAt) {
    // faster correct guess = more points; floor of 10.
    const remaining = remainingSeconds(roundEndAt);
    return Math.max(10, Math.round(100 * remaining / ROUND_SECONDS));
  }

  // ============================================================================
  // ROOM LIFECYCLE
  // ============================================================================

  // createRoom -> {roomId, code, playerId}
  VS.createRoom = async function (username) {
    const db = requireClient();

    // Generate a unique 6-char code (retry on the rare unique-constraint clash).
    let code, room, attempts = 0;
    while (attempts < 6) {
      attempts++;
      code = randomCode();
      const res = await db
        .from('rooms')
        .insert({ code: code, status: 'lobby' })
        .select()
        .single();
      if (!res.error) { room = res.data; break; }
      // 23505 = unique_violation -> try another code; otherwise bail.
      if (res.error.code !== '23505') throw res.error;
    }
    if (!room) throw new Error('[VS] could not generate a unique room code.');

    // Host is the first player, draw_order 0.
    const { data: player, error: pErr } = await db
      .from('players')
      .insert({ room_id: room.id, username: username, draw_order: 0 })
      .select()
      .single();
    if (pErr) throw pErr;

    // Record host on the room.
    const { error: uErr } = await db
      .from('rooms')
      .update({ host_id: player.id })
      .eq('id', room.id);
    if (uErr) throw uErr;

    return { roomId: room.id, code: room.code, playerId: player.id };
  };

  // joinRoom -> {roomId, playerId}
  VS.joinRoom = async function (code, username) {
    const db = requireClient();

    const { data: room, error: rErr } = await db
      .from('rooms')
      .select('id')
      .eq('code', String(code).toUpperCase().trim())
      .single();
    if (rErr || !room) throw new Error('[VS] room not found for code: ' + code);

    // Next draw_order = current max + 1.
    const { data: existing, error: eErr } = await db
      .from('players')
      .select('draw_order')
      .eq('room_id', room.id)
      .order('draw_order', { ascending: false })
      .limit(1);
    if (eErr) throw eErr;

    const nextOrder = (existing && existing.length && existing[0].draw_order != null)
      ? existing[0].draw_order + 1
      : 0;

    const { data: player, error: pErr } = await db
      .from('players')
      .insert({ room_id: room.id, username: username, draw_order: nextOrder })
      .select()
      .single();
    if (pErr) throw pErr;

    return { roomId: room.id, playerId: player.id };
  };

  // startGame — host transitions lobby -> drawing, sets first drawer + options.
  VS.startGame = async function (roomId) {
    const db = requireClient();

    // First drawer is the player with draw_order 0.
    const { data: firstDrawer, error: dErr } = await db
      .from('players')
      .select('id, draw_order')
      .eq('room_id', roomId)
      .order('draw_order', { ascending: true })
      .limit(1)
      .single();
    if (dErr || !firstDrawer) throw new Error('[VS] no players in room to start.');

    const options = pickWordOptions();

    const { error: uErr } = await db
      .from('rooms')
      .update({
        status: 'drawing',
        current_round: 1,
        current_drawer: firstDrawer.id,
        drawer_order: firstDrawer.draw_order,
        word_options: options,
        current_word: null,           // drawer must choose first
        round_end_at: roundEndIso()
      })
      .eq('id', roomId);
    if (uErr) throw uErr;

    // Fresh round: nobody has guessed yet.
    await db.from('players').update({ has_guessed: false }).eq('room_id', roomId);
  };

  // chooseWord — drawer commits 1 of the 3 offered words; resets the timer.
  VS.chooseWord = async function (roomId, word) {
    const db = requireClient();
    const { error } = await db
      .from('rooms')
      .update({ current_word: word, round_end_at: roundEndIso() })
      .eq('id', roomId);
    if (error) throw error;
  };

  // ============================================================================
  // REALTIME SUBSCRIPTION
  // ============================================================================
  VS.subscribeToRoom = function (roomId, playerId, handlers) {
    const db = requireClient();
    handlers = handlers || {};

    // Tear down a previous subscription if re-subscribing.
    if (channel) { try { db.removeChannel(channel); } catch (e) {} channel = null; }

    channel = db.channel('room:' + roomId, {
      config: { broadcast: { self: false } }
    });

    // --- Strokes: broadcast (no DB) ---
    channel.on('broadcast', { event: 'stroke' }, function (msg) {
      if (handlers.onStroke) handlers.onStroke(msg.payload);
    });

    // --- Messages: postgres INSERT ---
    channel.on('postgres_changes', {
      event: 'INSERT', schema: 'public', table: 'messages',
      filter: 'room_id=eq.' + roomId
    }, async function (payload) {
      const row = payload.new;
      let username = 'player';
      try {
        const { data } = await db
          .from('players').select('username').eq('id', row.player_id).single();
        if (data && data.username) username = data.username;
      } catch (e) { /* best-effort */ }
      if (handlers.onMessage) {
        handlers.onMessage({
          username: username,
          content: row.content,
          is_correct: row.is_correct
        });
      }
    });

    // --- Players: any change -> re-query full list ordered by score ---
    channel.on('postgres_changes', {
      event: '*', schema: 'public', table: 'players',
      filter: 'room_id=eq.' + roomId
    }, async function () {
      const { data, error } = await db
        .from('players')
        .select('id, username, score, has_guessed, is_online')
        .eq('room_id', roomId)
        .order('score', { ascending: false });
      if (!error && handlers.onPlayers) handlers.onPlayers(data || []);
    });

    // --- Room state: UPDATE -> emit mapped state + bridge drawer word UI ---
    channel.on('postgres_changes', {
      event: 'UPDATE', schema: 'public', table: 'rooms',
      filter: 'id=eq.' + roomId
    }, function (payload) {
      emitState(payload.new);
    });

    // Shared state emitter. Maps a rooms row to the onState payload AND bridges
    // the drawer-only word UI to the globals app.js/canvas.js read
    // (window.VS_WORD_CHOICES + window.VS_CURRENT_WORD). Only word_masked goes
    // into the onState payload; the real word + the 3 choices are exposed via
    // globals ONLY for the active drawer (this playerId === current_drawer).
    function emitState(r) {
      if (!r) return;
      const amDrawer = r.current_drawer === playerId;
      window.VS_CURRENT_WORD = (amDrawer && r.current_word) ? r.current_word : null;
      window.VS_WORD_CHOICES =
        (amDrawer && !r.current_word &&
         Array.isArray(r.word_options) && r.word_options.length)
          ? r.word_options
          : null;
      if (handlers.onState) {
        handlers.onState({
          status: r.status,
          current_round: r.current_round,
          total_rounds: r.total_rounds,
          round_end_at: r.round_end_at,
          drawer_id: r.current_drawer,
          word_masked: maskWord(r.current_word)
        });
      }
    }

    channel.subscribe(function (status) {
      // On (re)subscribe, push an initial snapshot so a client that joins the
      // lobby (or an in-progress room) immediately sees the current player list
      // and room state instead of waiting for the next change event.
      if (status !== 'SUBSCRIBED') return;
      db.from('players')
        .select('id, username, score, has_guessed, is_online')
        .eq('room_id', roomId)
        .order('score', { ascending: false })
        .then(function (res) {
          if (!res.error && handlers.onPlayers) handlers.onPlayers(res.data || []);
        });
      db.from('rooms')
        .select('status, current_round, total_rounds, round_end_at, current_drawer, current_word, word_options')
        .eq('id', roomId)
        .single()
        .then(function (res) {
          if (!res.error) emitState(res.data);
        });
    });
    return channel;
  };

  // ============================================================================
  // STROKES (broadcast only, no DB write)
  // ============================================================================
  VS.broadcastStroke = function (roomId, stroke) {
    if (!channel) {
      console.error('[VS] broadcastStroke called before subscribeToRoom.');
      return;
    }
    channel.send({ type: 'broadcast', event: 'stroke', payload: stroke });
  };

  // ============================================================================
  // GUESSING + SCORING
  // ============================================================================
  // submitGuess -> {correct}
  // Default path = client-side compare. Set USE_EDGE_FUNCTIONS=true to use the
  // secure server-side validator at api/guess.js instead.
  VS.submitGuess = async function (roomId, playerId, text) {
    if (USE_EDGE_FUNCTIONS) {
      const res = await fetch(EDGE_BASE + '/api/guess', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: roomId, playerId: playerId, text: text })
      });
      return res.json(); // { correct, points }
    }

    const db = requireClient();
    const guess = String(text || '').trim().toLowerCase();

    // Load room to compare against the (masked-to-others) current_word + timer.
    const { data: room, error: rErr } = await db
      .from('rooms')
      .select('current_word, round_end_at, current_drawer')
      .eq('id', roomId)
      .single();
    if (rErr || !room) throw new Error('[VS] room not found for guess.');

    const target = (room.current_word || '').trim().toLowerCase();
    const correct = !!target && guess === target;

    // Persist the chat message (drives onMessage for everyone).
    const { error: mErr } = await db
      .from('messages')
      .insert({ room_id: roomId, player_id: playerId, content: text, is_correct: correct });
    if (mErr) throw mErr;

    let points = 0;
    if (correct) {
      points = scoreFor(room.round_end_at);

      // Award the guesser (read current score, then add). Mark has_guessed.
      const { data: me } = await db
        .from('players').select('score').eq('id', playerId).single();
      await db.from('players')
        .update({ score: (me ? me.score : 0) + points, has_guessed: true })
        .eq('id', playerId);

      // Small bonus to the drawer per correct guesser.
      if (room.current_drawer) {
        const { data: drawer } = await db
          .from('players').select('score').eq('id', room.current_drawer).single();
        if (drawer) {
          await db.from('players')
            .update({ score: drawer.score + DRAWER_BONUS })
            .eq('id', room.current_drawer);
        }
      }

      // If every non-drawer has now guessed, advance the round.
      const { data: pending } = await db
        .from('players')
        .select('id')
        .eq('room_id', roomId)
        .eq('has_guessed', false)
        .neq('id', room.current_drawer);
      if (pending && pending.length === 0) {
        await VS.advanceRound(roomId);
      }
    }

    return { correct: correct, points: points };
  };

  // ============================================================================
  // ROUND STATE MACHINE
  // ============================================================================
  // advanceRound — rotate drawer by draw_order; wrap -> next round; past last
  // round -> 'finished'. Resets has_guessed and offers fresh word options.
  VS.advanceRound = async function (roomId) {
    if (USE_EDGE_FUNCTIONS) {
      const res = await fetch(EDGE_BASE + '/api/advance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: roomId })
      });
      return res.json();
    }

    const db = requireClient();

    const { data: room, error: rErr } = await db
      .from('rooms')
      .select('current_round, total_rounds, drawer_order')
      .eq('id', roomId)
      .single();
    if (rErr || !room) throw new Error('[VS] room not found for advance.');

    // Ordered players for rotation.
    const { data: players, error: pErr } = await db
      .from('players')
      .select('id, draw_order')
      .eq('room_id', roomId)
      .order('draw_order', { ascending: true });
    if (pErr || !players || !players.length) throw new Error('[VS] no players to advance.');

    // Find the index of the current drawer, then step to the next one.
    let curIdx = players.findIndex(function (p) { return p.draw_order === room.drawer_order; });
    if (curIdx < 0) curIdx = 0;
    const nextIdx = (curIdx + 1) % players.length;
    const wrapped = nextIdx === 0;             // completed a full lap of drawers
    let nextRound = room.current_round + (wrapped ? 1 : 0);

    // Reset guess flags for the new turn.
    await db.from('players').update({ has_guessed: false }).eq('room_id', roomId);

    // Game over?
    if (wrapped && nextRound > room.total_rounds) {
      const { error } = await db
        .from('rooms')
        .update({ status: 'finished', current_word: null, round_end_at: null })
        .eq('id', roomId);
      if (error) throw error;
      return { finished: true };
    }

    const nextDrawer = players[nextIdx];
    const options = pickWordOptions();

    const { error: uErr } = await db
      .from('rooms')
      .update({
        status: 'drawing',
        current_round: nextRound,
        current_drawer: nextDrawer.id,
        drawer_order: nextDrawer.draw_order,
        word_options: options,
        current_word: null,           // new drawer must choose
        round_end_at: roundEndIso()
      })
      .eq('id', roomId);
    if (uErr) throw uErr;

    return { finished: false, drawer_id: nextDrawer.id, current_round: nextRound };
  };

  // ============================================================================
  // DRAWER HELPERS (word options + real word, fetched only when needed)
  // ============================================================================
  // The drawer reads their 3 choices from rooms.word_options via this helper,
  // then commits one with VS.chooseWord. word_options is NOT broadcast in
  // onState (only word_masked is), so it does not leak to guessers passively.
  VS.getWordOptions = async function (roomId) {
    const db = requireClient();
    const { data, error } = await db
      .from('rooms').select('word_options').eq('id', roomId).single();
    if (error) throw error;
    return (data && data.word_options) || [];
  };

  // The active drawer fetches the real committed word to display it locally.
  VS.getCurrentWord = async function (roomId) {
    const db = requireClient();
    const { data, error } = await db
      .from('rooms').select('current_word').eq('id', roomId).single();
    if (error) throw error;
    return data ? data.current_word : null;
  };

  // ============================================================================
  // LEAVE
  // ============================================================================
  VS.leaveRoom = async function (roomId, playerId) {
    const db = requireClient();
    if (channel) { try { db.removeChannel(channel); } catch (e) {} channel = null; }
    const { error } = await db
      .from('players').update({ is_online: false }).eq('id', playerId);
    if (error) throw error;
  };

  // Auto-init on load (safe: logs and returns if config is missing).
  VS.init();
})();
