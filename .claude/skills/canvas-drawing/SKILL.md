---
name: canvas-drawing
description: HTML5 canvas freehand drawing for real-time multiplayer — pointer + touch input, devicePixelRatio-crisp rendering, normalized 0..1 coordinates for resolution-independent broadcast, brush state, and clear.
---

# HTML5 Canvas Drawing (multiplayer-ready)

## 1. Crisp canvas (handle devicePixelRatio)

A canvas styled to N CSS pixels but with a backing store of N device pixels looks blurry. Scale the backing store:

```js
function setupCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  canvas.width  = rect.width  * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  return ctx;
}
```

## 2. Normalized 0..1 coordinates (the key to multiplayer)

Never broadcast raw pixel coords — peers may have different canvas sizes. Send fractions of width/height; each client converts back to its own pixels.

```js
function toNorm(e, canvas) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
}
function toPx(n, canvas) {
  const r = canvas.getBoundingClientRect();
  return { x: n.x * r.width, y: n.y * r.height };
}
```

**Stroke shape (the wire format):** `{ x0, y0, x1, y1, color, size }` with x/y in `0..1`.

## 3. Pointer AND touch

```js
function down(e) { drawing = true; last = toNorm(point(e), canvas); }
function move(e) {
  if (!drawing) return;
  const cur = toNorm(point(e), canvas);
  const stroke = { x0:last.x, y0:last.y, x1:cur.x, y1:cur.y, color:brush.color, size:brush.size };
  drawSegment(stroke);                 // local
  window.VS?.broadcastStroke(roomId, stroke); // remote (guard if VS absent)
  last = cur;
}
function up() { drawing = false; }
// point(e): mouse uses e; touch uses e.touches[0]; call e.preventDefault() on touch* to stop scroll.
```

## 4. Render an incoming stroke

```js
function drawSegment(s) {
  const a = toPx({x:s.x0,y:s.y0}, canvas), b = toPx({x:s.x1,y:s.y1}, canvas);
  ctx.strokeStyle = s.color; ctx.lineWidth = s.size;
  ctx.beginPath(); ctx.moveTo(a.x,a.y); ctx.lineTo(b.x,b.y); ctx.stroke();
}
```

## 5. Brush state + clear

Keep a tiny shared state object so the toolbar and the draw loop agree:
```js
window.VS_BRUSH = { color: '#222', size: 4 };
function clear() { ctx.clearRect(0,0,canvas.width,canvas.height); /* repaint white bg */ }
```
Broadcast clears as a sentinel on the same stroke channel (`{clear:true}`) and honor it in your render handler — one event type, no extra plumbing.

## Gotchas

- **Single taps** (down→up with no move) draw nothing unless you render a dot on `down`.
- **Gate drawing** to the active drawer only (`setDrawingEnabled(bool)`), or every client paints.
- **Resize:** re-running `setupCanvas` clears the canvas — only do it on real size changes, and re-apply `ctx.scale`.
- **Throttle** very dense `move` events (e.g. coalesce to ~60fps) if the broadcast channel gets chatty.
