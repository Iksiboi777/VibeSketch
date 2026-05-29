/* =============================================================================
 * app.js — VibeSketch UI glue + screen routing (Canvas agent)
 *
 * Owns client state, wires DOM events to the window.VS contract, and routes
 * between the three screens based on onState payloads.
 *
 * CONTRACT (window.VS):
 *   CONSUMES (defined by supabase.js): init, createRoom, joinRoom, startGame,
 *     subscribeToRoom, broadcastStroke (used in canvas.js), submitGuess,
 *     chooseWord, advanceRound, leaveRoom.
 *   PROVIDED elsewhere (canvas.js): renderStroke, clearCanvas.
 *   GLOBAL HOOKS used here: window.setDrawingEnabled, window.setBrushColor,
 *     window.setBrushSize, window.VS_ROOM_ID, window.VS_BRUSH.
 * ========================================================================== */

(function () {
  "use strict";

  /* ===========================================================================
   * 1. SAFE STUBS — so the UI flows fully standalone (no backend).
   *    If window.VS or a fn is missing, install a stub that warns once and
   *    resolves sensibly. Real supabase.js (loaded earlier) takes precedence.
   * ======================================================================== */
  window.VS = window.VS || {};

  function stub(name, impl) {
    if (typeof window.VS[name] !== "function") {
      window.VS[name] = function () {
        console.warn("[stub] VS." + name + " not ready");
        return impl ? impl.apply(null, arguments) : undefined;
      };
    }
  }

  // Generate a short, friendly room code for solo/stub mode.
  function fakeCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let s = "";
    for (let i = 0; i < 5; i++)
      s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  stub("init");
  stub("createRoom", function (username) {
    return Promise.resolve({
      roomId: "stub-room",
      code: fakeCode(),
      playerId: "stub-me",
    });
  });
  stub("joinRoom", function (code, username) {
    return Promise.resolve({ roomId: "stub-room", playerId: "stub-me" });
  });
  stub("startGame");
  stub("subscribeToRoom", function (roomId, playerId, handlers) {
    // In stub mode, drive a tiny fake game so the UI is click-through testable.
    startStubLoop(handlers);
  });
  // broadcastStroke is consumed by canvas.js; stub here too for completeness.
  stub("broadcastStroke");
  stub("submitGuess", function (roomId, playerId, text) {
    return Promise.resolve({ correct: false });
  });
  stub("chooseWord");
  stub("advanceRound");
  stub("leaveRoom");

  /* ===========================================================================
   * 2. CLIENT STATE
   * ======================================================================== */
  const state = {
    roomId: null,
    playerId: null,
    username: "",
    isHost: false,
    isDrawer: false,
    players: [],
    room: null, // last onState payload
  };

  let countdownTimer = null;

  /* ===========================================================================
   * 3. DOM REFS
   * ======================================================================== */
  const $ = (id) => document.getElementById(id);

  const screens = {
    lobby: $("screen-lobby"),
    game: $("screen-game"),
    leaderboard: $("screen-leaderboard"),
  };

  // Lobby
  const inputUsername = $("input-username");
  const btnCreate = $("btn-create");
  const inputCode = $("input-code");
  const btnJoin = $("btn-join");
  const lobbyError = $("lobby-error");
  const entryCard = $("entry-card");
  const waitingCard = $("waiting-card");
  const roomCodeValue = $("room-code-value");
  const btnCopyCode = $("btn-copy-code");
  const lobbyPlayers = $("lobby-players");
  const btnStart = $("btn-start");
  const waitingHint = $("waiting-hint");

  // Game
  const roundIndicator = $("round-indicator");
  const wordDisplay = $("word-display");
  const timerEl = $("timer");
  const timerValue = $("timer-value");
  const scoreboardList = $("scoreboard-list");
  const toolbar = $("toolbar");
  const swatches = $("swatches");
  const brushSizes = $("brush-sizes");
  const btnClear = $("btn-clear");
  const chatMessages = $("chat-messages");
  const chatForm = $("chat-form");
  const chatInput = $("chat-input");
  const chatSend = $("chat-send");
  const wordModal = $("word-modal");
  const wordChoices = $("word-choices");

  // Leaderboard
  const finalStandings = $("final-standings");
  const btnPlayAgain = $("btn-play-again");
  const btnNewRoom = $("btn-new-room");

  /* ===========================================================================
   * 4. SCREEN ROUTING
   * ======================================================================== */
  function showScreen(name) {
    Object.keys(screens).forEach((key) => {
      screens[key].classList.toggle("active", key === name);
    });
  }

  /* ===========================================================================
   * 5. LOBBY: create / join
   * ======================================================================== */
  function setError(msg) {
    lobbyError.textContent = msg || "";
  }

  function getUsername() {
    return (inputUsername.value || "").trim();
  }

  async function handleCreate() {
    const username = getUsername();
    if (!username) {
      setError("Enter a name first.");
      return;
    }
    setError("");
    btnCreate.disabled = true;
    try {
      const res = await window.VS.createRoom(username);
      state.username = username;
      state.roomId = res.roomId;
      state.playerId = res.playerId;
      state.isHost = true;
      window.VS_ROOM_ID = res.roomId; // canvas.js reads this for broadcast
      enterWaitingArea(res.code, true);
      subscribe();
    } catch (err) {
      console.error(err);
      setError("Could not create room.");
    } finally {
      btnCreate.disabled = false;
    }
  }

  async function handleJoin() {
    const username = getUsername();
    const code = (inputCode.value || "").trim().toUpperCase();
    if (!username) {
      setError("Enter a name first.");
      return;
    }
    if (!code) {
      setError("Enter a room code.");
      return;
    }
    setError("");
    btnJoin.disabled = true;
    try {
      const res = await window.VS.joinRoom(code, username);
      state.username = username;
      state.roomId = res.roomId;
      state.playerId = res.playerId;
      state.isHost = false;
      window.VS_ROOM_ID = res.roomId;
      enterWaitingArea(code, false);
      subscribe();
    } catch (err) {
      console.error(err);
      setError("Could not join — check the code.");
    } finally {
      btnJoin.disabled = false;
    }
  }

  function enterWaitingArea(code, isHost) {
    entryCard.classList.add("hidden");
    waitingCard.classList.remove("hidden");
    roomCodeValue.textContent = code || "------";
    // Host sees Start button; others see the waiting hint.
    btnStart.classList.toggle("hidden", !isHost);
    waitingHint.classList.toggle("hidden", isHost);
  }

  /* ===========================================================================
   * 6. SUBSCRIBE + HANDLERS
   * ======================================================================== */
  function subscribe() {
    window.VS.subscribeToRoom(state.roomId, state.playerId, {
      onStroke: handleStroke,
      onMessage: handleMessage,
      onState: handleState,
      onPlayers: handlePlayers,
    });
  }

  // Route incoming remote strokes to the canvas renderer (provided by canvas.js).
  function handleStroke(stroke) {
    if (window.VS && typeof window.VS.renderStroke === "function") {
      window.VS.renderStroke(stroke);
    }
  }

  // Append a chat / guess / system message.
  function handleMessage(msg) {
    if (!msg) return;
    appendChat(msg);
  }

  // Update the live player list (used in both lobby + game).
  function handlePlayers(players) {
    state.players = Array.isArray(players) ? players : [];
    renderLobbyPlayers();
    renderScoreboard();
  }

  // The big one: round/timer/word + screen switching by status.
  function handleState(s) {
    if (!s) return;
    state.room = s;

    // Drawer flag drives toolbar / drawing / chat input gating.
    state.isDrawer = s.drawer_id != null && s.drawer_id === state.playerId;

    // --- Screen routing by status ---
    if (s.status === "finished") {
      stopCountdown();
      window.setDrawingEnabled && window.setDrawingEnabled(false);
      renderLeaderboard();
      showScreen("leaderboard");
      return;
    }

    if (s.status === "lobby") {
      showScreen("lobby");
      return;
    }

    // Any active round status ("drawing" / "guessing") => game screen.
    showScreen("game");

    // Round indicator.
    if (s.current_round != null && s.total_rounds != null) {
      roundIndicator.textContent =
        "Round " + s.current_round + "/" + s.total_rounds;
    }

    // Word display: full word for drawer, masked for guessers.
    updateWordDisplay(s);

    // Toolbar + drawing gating.
    toolbar.classList.toggle("hidden", !state.isDrawer);
    window.setDrawingEnabled && window.setDrawingEnabled(state.isDrawer);

    // Chat input disabled for the drawer (can't guess your own word).
    setChatEnabled(!state.isDrawer);

    // Fresh canvas at the start of a turn the renderer owns the rest.
    // (Backend also broadcasts a clear; this keeps stub mode tidy.)
    // We only clear when the drawer is presented the word modal below.

    // Word-choice modal: shown only to the drawer during the "drawing"
    // (pre-pick) phase if the backend provides choices. The contract's
    // onState doesn't carry word choices, so we surface them via a separate
    // hook (window.VS_WORD_CHOICES) if present; otherwise hide the modal.
    maybeShowWordModal(s);

    // Countdown toward round_end_at.
    startCountdown(s.round_end_at);

    renderScoreboard();
  }

  function updateWordDisplay(s) {
    // If we're the drawer and a chosen word is known, show it plainly.
    if (state.isDrawer && window.VS_CURRENT_WORD) {
      wordDisplay.textContent = window.VS_CURRENT_WORD;
      return;
    }
    // Otherwise show the masked word, spaced for readability.
    const masked = s.word_masked || "";
    wordDisplay.textContent = masked
      ? masked.split("").join(" ")
      : "_ _ _ _";
  }

  /* ===========================================================================
   * 7. WORD-CHOICE MODAL
   *    Contract note: onState does not include the 3 choices. We read them
   *    from an optional window.VS_WORD_CHOICES array that supabase.js may set
   *    before/with the state event. In stub mode we inject our own choices.
   * ======================================================================== */
  function maybeShowWordModal(s) {
    const choices = window.VS_WORD_CHOICES;
    const needsPick =
      state.isDrawer && Array.isArray(choices) && choices.length > 0;
    if (!needsPick) {
      wordModal.classList.add("hidden");
      return;
    }
    renderWordChoices(choices);
    wordModal.classList.remove("hidden");
  }

  function renderWordChoices(choices) {
    wordChoices.innerHTML = "";
    choices.forEach((word) => {
      const btn = document.createElement("button");
      btn.className = "word-choice-btn";
      btn.textContent = word;
      btn.addEventListener("click", () => {
        window.VS.chooseWord(state.roomId, word); // CONTRACT
        window.VS_CURRENT_WORD = word; // remember for word display
        window.VS_WORD_CHOICES = null;
        wordModal.classList.add("hidden");
        wordDisplay.textContent = word;
      });
      wordChoices.appendChild(btn);
    });
  }

  /* ===========================================================================
   * 8. CHAT
   * ======================================================================== */
  function setChatEnabled(enabled) {
    chatInput.disabled = !enabled;
    chatSend.disabled = !enabled;
    chatInput.placeholder = enabled
      ? "Type your guess…"
      : "You're drawing — no guessing!";
  }

  function appendChat(msg) {
    const li = document.createElement("li");
    if (msg.is_correct) {
      li.className = "correct";
      li.textContent = (msg.username || "Someone") + " guessed it! 🎉";
    } else if (!msg.username) {
      // System message (no username) — muted styling.
      li.className = "system";
      li.textContent = msg.content || "";
    } else {
      const name = document.createElement("span");
      name.className = "chat-name";
      name.textContent = msg.username + ": ";
      li.appendChild(name);
      li.appendChild(document.createTextNode(msg.content || ""));
    }
    chatMessages.appendChild(li);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  async function handleGuessSubmit(evt) {
    evt.preventDefault();
    const text = (chatInput.value || "").trim();
    if (!text || chatInput.disabled) return;
    chatInput.value = "";
    try {
      await window.VS.submitGuess(state.roomId, state.playerId, text); // CONTRACT
    } catch (err) {
      console.error(err);
    }
  }

  /* ===========================================================================
   * 9. PLAYER LISTS / SCOREBOARD / LEADERBOARD
   * ======================================================================== */
  function renderLobbyPlayers() {
    lobbyPlayers.innerHTML = "";
    state.players.forEach((p, idx) => {
      const li = document.createElement("li");
      const dot = document.createElement("span");
      dot.className = "avatar-dot" + (p.is_online === false ? " offline" : "");
      li.appendChild(dot);
      li.appendChild(document.createTextNode(p.username || "Player"));
      // First player is treated as host badge (best-effort visual hint).
      if (idx === 0) {
        const badge = document.createElement("span");
        badge.className = "host-badge";
        badge.textContent = "HOST";
        li.appendChild(badge);
      }
      lobbyPlayers.appendChild(li);
    });
  }

  function renderScoreboard() {
    scoreboardList.innerHTML = "";
    const drawerId = state.room ? state.room.drawer_id : null;
    // Sort by score desc for a live ranking feel.
    const sorted = state.players
      .slice()
      .sort((a, b) => (b.score || 0) - (a.score || 0));
    sorted.forEach((p) => {
      const li = document.createElement("li");
      if (p.has_guessed) li.classList.add("has-guessed");
      if (drawerId != null && p.id === drawerId) li.classList.add("is-drawer");
      if (p.id === state.playerId) li.classList.add("is-me");

      const name = document.createElement("span");
      name.className = "score-name";
      name.textContent = p.username || "Player";
      li.appendChild(name);

      // Pencil marks the current drawer.
      if (drawerId != null && p.id === drawerId) {
        const pencil = document.createElement("span");
        pencil.className = "pencil-badge";
        pencil.textContent = "✏️";
        li.appendChild(pencil);
      }

      const val = document.createElement("span");
      val.className = "score-val";
      val.textContent = p.score || 0;
      li.appendChild(val);

      scoreboardList.appendChild(li);
    });
  }

  function renderLeaderboard() {
    finalStandings.innerHTML = "";
    const sorted = state.players
      .slice()
      .sort((a, b) => (b.score || 0) - (a.score || 0));
    sorted.forEach((p) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "stand-name";
      name.textContent = p.username || "Player";
      const score = document.createElement("span");
      score.className = "stand-score";
      score.textContent = (p.score || 0) + " pts";
      li.appendChild(name);
      li.appendChild(score);
      finalStandings.appendChild(li);
    });
  }

  /* ===========================================================================
   * 10. COUNTDOWN TIMER (ticks every 1s toward round_end_at)
   * ======================================================================== */
  function startCountdown(roundEndAt) {
    stopCountdown();
    if (!roundEndAt) {
      timerValue.textContent = "–";
      return;
    }
    const endMs = new Date(roundEndAt).getTime();
    function tick() {
      const remaining = Math.max(0, Math.round((endMs - Date.now()) / 1000));
      timerValue.textContent = remaining;
      timerEl.classList.toggle("low", remaining <= 10);
      if (remaining <= 0) stopCountdown();
    }
    tick();
    countdownTimer = setInterval(tick, 1000);
  }

  function stopCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  /* ===========================================================================
   * 11. TOOLBAR (swatches + brush sizes + clear)
   * ======================================================================== */
  const PALETTE = [
    "#111827", // ink
    "#ffffff", // white (eraser-ish on white bg)
    "#ef4444", // red
    "#f97316", // orange
    "#eab308", // yellow
    "#22c55e", // green
    "#06b6d4", // cyan
    "#3b82f6", // blue
    "#8b5cf6", // purple
    "#ec4899", // pink
    "#a16207", // brown
    "#6b7280", // gray
  ];

  function buildSwatches() {
    PALETTE.forEach((color, i) => {
      const b = document.createElement("button");
      b.className = "swatch" + (i === 0 ? " active" : "");
      b.style.background = color;
      b.setAttribute("aria-label", "Color " + color);
      b.addEventListener("click", () => {
        window.setBrushColor && window.setBrushColor(color);
        swatches
          .querySelectorAll(".swatch")
          .forEach((s) => s.classList.remove("active"));
        b.classList.add("active");
      });
      swatches.appendChild(b);
    });
  }

  function wireBrushSizes() {
    brushSizes.querySelectorAll(".brush-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const size = parseInt(btn.getAttribute("data-size"), 10);
        window.setBrushSize && window.setBrushSize(size);
        brushSizes
          .querySelectorAll(".brush-btn")
          .forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });
  }

  /* ===========================================================================
   * 12. WIRE EVENTS
   * ======================================================================== */
  function wireEvents() {
    btnCreate.addEventListener("click", handleCreate);
    btnJoin.addEventListener("click", handleJoin);
    inputCode.addEventListener("keydown", (e) => {
      if (e.key === "Enter") handleJoin();
    });
    inputUsername.addEventListener("keydown", (e) => {
      if (e.key === "Enter") handleCreate();
    });

    btnCopyCode.addEventListener("click", () => {
      const code = roomCodeValue.textContent;
      if (navigator.clipboard) {
        navigator.clipboard.writeText(code).then(() => {
          btnCopyCode.textContent = "Copied!";
          setTimeout(() => (btnCopyCode.textContent = "Copy code"), 1500);
        });
      }
    });

    btnStart.addEventListener("click", () => {
      window.VS.startGame(state.roomId); // CONTRACT
    });

    chatForm.addEventListener("submit", handleGuessSubmit);

    btnClear.addEventListener("click", () => {
      window.VS.clearCanvas && window.VS.clearCanvas(); // local
      // Broadcast a clear-stroke so peers wipe too (sentinel: size 0).
      // The backend may also expose a dedicated clear; we keep it simple.
      if (state.isDrawer && window.VS.broadcastStroke && state.roomId) {
        window.VS.broadcastStroke(state.roomId, { clear: true });
      }
    });

    btnPlayAgain.addEventListener("click", resetToLobby);
    btnNewRoom.addEventListener("click", resetToLobby);
  }

  function resetToLobby() {
    // Leave the room (best-effort) and reset the UI back to entry.
    if (state.roomId && state.playerId) {
      try {
        window.VS.leaveRoom(state.roomId, state.playerId); // CONTRACT
      } catch (e) {
        /* ignore */
      }
    }
    stopCountdown();
    state.roomId = null;
    state.playerId = null;
    state.isHost = false;
    state.isDrawer = false;
    state.players = [];
    state.room = null;
    window.VS_ROOM_ID = null;
    window.VS_CURRENT_WORD = null;
    window.VS_WORD_CHOICES = null;

    entryCard.classList.remove("hidden");
    waitingCard.classList.add("hidden");
    chatMessages.innerHTML = "";
    window.VS.clearCanvas && window.VS.clearCanvas();
    showScreen("lobby");
  }

  /* ===========================================================================
   * 13. STUB GAME LOOP — only runs when there's no real backend, to make the
   *      UI fully click-through testable solo. A real subscribeToRoom from
   *      supabase.js replaces the stub and this never runs.
   * ======================================================================== */
  function startStubLoop(handlers) {
    // Seed two players (me + a bot).
    const me = { id: state.playerId, username: state.username || "You", score: 0, has_guessed: false, is_online: true };
    const bot = { id: "bot-1", username: "DoodleBot", score: 0, has_guessed: false, is_online: true };
    handlers.onPlayers([me, bot]);

    handlers.onMessage({ content: "Room created — share the code!", username: null });

    // When the host starts, supabase.js would push state; in stub mode we
    // hook the Start button to kick off a fake round.
    btnStart.addEventListener(
      "click",
      function stubStart() {
        // Offer word choices to the drawer (me).
        window.VS_WORD_CHOICES = ["cat", "rocket", "pizza"];
        handlers.onState({
          status: "drawing",
          current_round: 1,
          total_rounds: 3,
          round_end_at: new Date(Date.now() + 60000).toISOString(),
          drawer_id: state.playerId,
          word_masked: "___",
        });

        // Simulate a guess + scoring after a delay, then finish.
        setTimeout(() => {
          handlers.onMessage({ username: "DoodleBot", content: "is it a dog?" });
        }, 4000);
        setTimeout(() => {
          handlers.onMessage({ username: "DoodleBot", content: "cat", is_correct: true });
          bot.score = 100;
          bot.has_guessed = true;
          handlers.onPlayers([me, bot]);
        }, 7000);
        setTimeout(() => {
          handlers.onState({
            status: "finished",
            current_round: 3,
            total_rounds: 3,
            round_end_at: null,
            drawer_id: null,
            word_masked: "",
          });
        }, 11000);
      },
      { once: true }
    );
  }

  /* ===========================================================================
   * 14. BOOT
   * ======================================================================== */
  function boot() {
    buildSwatches();
    wireBrushSizes();
    wireEvents();
    setChatEnabled(true);
    try {
      window.VS.init && window.VS.init(); // CONTRACT (no-op stub if absent)
    } catch (e) {
      console.warn("[app] VS.init failed:", e);
    }
    showScreen("lobby");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
