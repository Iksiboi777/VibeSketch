/* =============================================================================
 * canvas.js — VibeSketch drawing engine (Canvas agent)
 *
 * Responsibilities:
 *   - Pointer + touch drawing on <canvas id="board">.
 *   - Tracks current color + brush size (shared via window.VS_BRUSH).
 *   - Emits normalized 0..1 strokes via window.VS.broadcastStroke (guarded).
 *   - DEFINES window.VS.renderStroke(stroke) and window.VS.clearCanvas().
 *   - Drawing only allowed when player is the active drawer
 *     (window.setDrawingEnabled(bool), called by app.js from onState).
 *
 * stroke shape: { x0, y0, x1, y1, color, size }  (x/y normalized 0..1)
 * ========================================================================== */

(function () {
  "use strict";

  // --- Shared brush state (toolbar in app.js mutates this) --------------------
  // Exposed on window so the toolbar can read/write a single source of truth.
  window.VS_BRUSH = window.VS_BRUSH || {
    color: "#111827",
    size: 6, // current pixel size at the canvas's CSS width
  };

  // The room id is owned by app.js; we read it at broadcast time.
  // app.js sets window.VS_ROOM_ID after create/join.
  function currentRoomId() {
    return window.VS_ROOM_ID || null;
  }

  // --- Canvas / context -------------------------------------------------------
  let canvas = null;
  let ctx = null;
  let dpr = window.devicePixelRatio || 1;

  // Whether the local player is allowed to draw (set by app.js via onState).
  let drawingEnabled = false;

  // In-progress drawing flag + last point (normalized coords).
  let isDrawing = false;
  let lastX = 0; // normalized 0..1
  let lastY = 0;

  // Throttle broadcasts to ~30fps so we don't flood Supabase Realtime.
  let lastBroadcastAt = 0;
  const BROADCAST_INTERVAL_MS = 33;

  /**
   * Size the backing store to match CSS size * devicePixelRatio so lines are
   * crisp on HiDPI screens. We scale the context so all draw calls use CSS px.
   */
  function resizeCanvas() {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    dpr = window.devicePixelRatio || 1;
    // Backing store in device pixels.
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // 1 unit = 1 CSS px
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    // Repaint white so the board is never transparent.
    paintBackground();
  }

  function paintBackground() {
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, rect.width, rect.height);
    ctx.restore();
  }

  // --- Coordinate helpers -----------------------------------------------------
  // We work in CSS pixels for drawing, but transmit normalized 0..1 so strokes
  // scale across differently-sized canvases on other clients.

  function eventToNormalized(evt) {
    const rect = canvas.getBoundingClientRect();
    let clientX, clientY;
    if (evt.touches && evt.touches.length) {
      clientX = evt.touches[0].clientX;
      clientY = evt.touches[0].clientY;
    } else if (evt.changedTouches && evt.changedTouches.length) {
      clientX = evt.changedTouches[0].clientX;
      clientY = evt.changedTouches[0].clientY;
    } else {
      clientX = evt.clientX;
      clientY = evt.clientY;
    }
    const x = (clientX - rect.left) / rect.width;
    const y = (clientY - rect.top) / rect.height;
    return { x: clamp01(x), y: clamp01(y) };
  }

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  // Draw a single segment given NORMALIZED endpoints + style. Used both for
  // local input and for VS.renderStroke (incoming remote strokes).
  function drawSegment(stroke) {
    if (!ctx || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x0 = stroke.x0 * rect.width;
    const y0 = stroke.y0 * rect.height;
    const x1 = stroke.x1 * rect.width;
    const y1 = stroke.y1 * rect.height;

    ctx.beginPath();
    ctx.strokeStyle = stroke.color || "#111827";
    // Brush size is normalized against canvas width so remote sizes match.
    ctx.lineWidth = (stroke.size || 6);
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }

  // --- Local input handlers ---------------------------------------------------
  function handleStart(evt) {
    if (!drawingEnabled) return;
    evt.preventDefault();
    isDrawing = true;
    const p = eventToNormalized(evt);
    lastX = p.x;
    lastY = p.y;
    // Dot on tap: draw a zero-length segment so single clicks leave a mark.
    emitAndDraw(p.x, p.y, p.x, p.y);
  }

  function handleMove(evt) {
    if (!drawingEnabled || !isDrawing) return;
    evt.preventDefault();
    const p = eventToNormalized(evt);
    emitAndDraw(lastX, lastY, p.x, p.y);
    lastX = p.x;
    lastY = p.y;
  }

  function handleEnd(evt) {
    if (!isDrawing) return;
    if (evt) evt.preventDefault();
    isDrawing = false;
  }

  /**
   * Draw a segment locally AND broadcast it (guarded). Single source for both
   * so local and remote rendering stay identical.
   */
  function emitAndDraw(x0, y0, x1, y1) {
    const stroke = {
      x0: x0,
      y0: y0,
      x1: x1,
      y1: y1,
      color: window.VS_BRUSH.color,
      size: window.VS_BRUSH.size,
    };
    drawSegment(stroke);
    // CONTRACT TOUCH-POINT: push the stroke to peers, throttled to ~30fps.
    const now = Date.now();
    if (
      window.VS &&
      typeof window.VS.broadcastStroke === "function" &&
      currentRoomId() &&
      now - lastBroadcastAt >= BROADCAST_INTERVAL_MS
    ) {
      try {
        window.VS.broadcastStroke(currentRoomId(), stroke);
        lastBroadcastAt = now;
      } catch (err) {
        console.warn("[canvas] broadcastStroke failed:", err);
      }
    }
  }

  // --- Public global hooks ----------------------------------------------------

  // app.js calls this from onState to gate local drawing to the active drawer.
  window.setDrawingEnabled = function (enabled) {
    drawingEnabled = !!enabled;
    if (canvas) {
      canvas.classList.toggle("is-drawer", drawingEnabled);
    }
    if (!drawingEnabled) {
      isDrawing = false; // stop any in-progress stroke
    }
  };

  // Toolbar convenience setters (app.js wires swatches/sizes to these).
  window.setBrushColor = function (color) {
    window.VS_BRUSH.color = color;
  };
  window.setBrushSize = function (size) {
    window.VS_BRUSH.size = size;
  };

  // --- Define the contract we PROVIDE on window.VS ----------------------------
  window.VS = window.VS || {};

  // Render an incoming remote stroke.
  window.VS.renderStroke = function (stroke) {
    if (!stroke) return;
    // Clear sentinel: a stroke {clear:true} means "wipe the board".
    if (stroke.clear) {
      window.VS.clearCanvas();
      return;
    }
    drawSegment(stroke);
  };

  // Wipe the local canvas (used on Clear, new round, etc.).
  window.VS.clearCanvas = function () {
    if (!ctx || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    ctx.clearRect(0, 0, rect.width, rect.height);
    paintBackground();
  };

  // --- Wire up after DOM is ready ---------------------------------------------
  function init() {
    canvas = document.getElementById("board");
    if (!canvas) {
      console.warn("[canvas] #board not found; drawing disabled.");
      return;
    }
    ctx = canvas.getContext("2d");

    resizeCanvas();

    // ResizeObserver fires when the canvas gets real dimensions — handles the
    // case where the canvas is inside a hidden screen at init time (width=0).
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        resizeCanvas();
      }).observe(canvas);
    }

    // Mouse
    canvas.addEventListener("mousedown", handleStart);
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleEnd);

    // Touch
    canvas.addEventListener("touchstart", handleStart, { passive: false });
    canvas.addEventListener("touchmove", handleMove, { passive: false });
    canvas.addEventListener("touchend", handleEnd, { passive: false });
    canvas.addEventListener("touchcancel", handleEnd, { passive: false });

    // Keep crisp + correctly scaled on resize. We snapshot then repaint blank;
    // remote/replay redraw is the backend's concern, so we just clear cleanly.
    let resizeTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeCanvas, 120);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
