"""
VibeSketch — 2-player multiplayer smoke test
Uses Python Playwright from MCP/.venv (already installed).

Run from the Vibe Coding Bootcamp root:
  MCP\\.venv\\Scripts\\python.exe -m pytest vibesketch/test_multiplayer.py -v -s

Requirements:
  - config.js must have real Supabase credentials
  - schema.sql must have been applied in Supabase
  - The test starts its own HTTP server on port 8000 (no manual step needed)

What this tests:
  1. Player 1 creates a room and gets a 6-char code
  2. Player 2 joins via that code — Player 1 sees them in the lobby
  3. Host starts the game — both players reach the game screen
  4. Player 1 (drawer) picks a word from the modal
  5. Player 1 draws a stroke — Player 2's VS.renderStroke is called (realtime broadcast)
  6. Player 2 types the correct guess — both see a correct-guess message
  7. Player 2's score is > 0
"""

import os
import subprocess
import time
import pytest
from playwright.sync_api import sync_playwright, Page

# ── Config ────────────────────────────────────────────────────────────────────
PORT = 8000
BASE_URL = f"http://localhost:{PORT}"
VIBESKETCH_DIR = os.path.dirname(os.path.abspath(__file__))

# Timeouts (ms) — generous to account for Supabase Realtime latency
SUPABASE_TIMEOUT = 8_000
NAV_TIMEOUT = 15_000


# ── Session-scoped HTTP server ─────────────────────────────────────────────────
@pytest.fixture(scope="session", autouse=True)
def http_server():
    """Serve vibesketch/ on localhost:8000 for the full test session."""
    proc = subprocess.Popen(
        ["python", "-m", "http.server", str(PORT)],
        cwd=VIBESKETCH_DIR,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)  # let server bind
    yield
    proc.terminate()


# ── Helpers ────────────────────────────────────────────────────────────────────
def load_page(page: Page):
    """Navigate to the game and wait for the VS namespace to be ready."""
    page.goto(BASE_URL, wait_until="domcontentloaded")
    # Wait until VS.createRoom is defined (supabase.js finished loading)
    page.wait_for_function("typeof window.VS?.createRoom === 'function'", timeout=NAV_TIMEOUT)


def inject_stroke_spy(page: Page):
    """Wrap VS.renderStroke to count incoming strokes. Call before subscribe."""
    page.evaluate("""
        window._strokeCount = 0;
        const _orig = window.VS?.renderStroke;
        if (_orig) {
            window.VS.renderStroke = function(s) {
                window._strokeCount++;
                return _orig.call(this, s);
            };
        }
    """)


# ── Main test ──────────────────────────────────────────────────────────────────
def test_two_player_draw_and_guess():
    with sync_playwright() as pw:
        # headless=False so you can watch it happen live; set True for CI
        browser = pw.chromium.launch(headless=False, slow_mo=400)

        # Two independent browser contexts = two isolated Supabase sessions
        ctx1 = browser.new_context()
        ctx2 = browser.new_context()
        page1 = ctx1.new_page()
        page2 = ctx2.new_page()

        # ── Step 1: Player 1 creates a room ───────────────────────────────────
        print("\n[1] Player 1 loading page...")
        load_page(page1)

        page1.fill("#input-username", "DrawBot")
        page1.click("#btn-create")

        # Waiting card appears with the room code
        page1.wait_for_selector("#waiting-card:not(.hidden)", timeout=NAV_TIMEOUT)
        room_code = page1.inner_text("#room-code-value").strip()
        assert len(room_code) == 6, f"Bad room code: {room_code!r}"
        print(f"[1] ✓ Room created — code: {room_code}")

        # ── Step 2: Player 2 joins ────────────────────────────────────────────
        print("[2] Player 2 joining...")
        load_page(page2)

        page2.fill("#input-username", "GuessBot")
        page2.fill("#input-code", room_code)
        page2.click("#btn-join")

        page2.wait_for_selector("#waiting-card:not(.hidden)", timeout=NAV_TIMEOUT)

        # Player 1 should now see GuessBot in the lobby list.
        # Wait specifically for GuessBot text (not just any li — DrawBot already has one).
        page1.locator("#lobby-players").get_by_text("GuessBot").wait_for(timeout=SUPABASE_TIMEOUT)
        print("[2] ✓ Player 2 joined — Player 1 sees GuessBot in lobby")

        # Inject stroke spy on Player 2 BEFORE the game subscription fires
        inject_stroke_spy(page2)

        # ── Step 3: Host starts the game ──────────────────────────────────────
        print("[3] Starting game...")
        page1.wait_for_selector("#btn-start:not(.hidden)", timeout=SUPABASE_TIMEOUT)
        page1.click("#btn-start")

        page1.wait_for_selector("#screen-game.active", timeout=NAV_TIMEOUT)
        page2.wait_for_selector("#screen-game.active", timeout=NAV_TIMEOUT)
        print("[3] ✓ Both players on game screen")

        # ── Step 4: Drawer picks a word ───────────────────────────────────────
        print("[4] Waiting for word-choice modal on Player 1 (drawer)...")
        page1.wait_for_selector("#word-modal:not(.hidden)", timeout=NAV_TIMEOUT)

        first_btn = page1.locator("#word-choices button").first
        chosen_word = first_btn.inner_text().strip().lower()
        first_btn.click()
        print(f"[4] ✓ Drawer chose word: '{chosen_word}'")

        # Give realtime a moment to propagate the word state
        page1.wait_for_timeout(1_500)

        # ── Step 5: Player 1 draws a stroke ───────────────────────────────────
        print("[5] Drawing stroke on canvas...")
        canvas = page1.locator("#board")
        box = canvas.bounding_box()
        assert box, "Canvas #board not found or has no bounding box"

        cx = box["x"] + box["width"] / 2
        cy = box["y"] + box["height"] / 2

        # Draw a horizontal line across the center
        page1.mouse.move(cx - 60, cy)
        page1.mouse.down()
        for i in range(12):
            page1.mouse.move(cx - 60 + i * 10, cy)
            page1.wait_for_timeout(30)
        page1.mouse.up()
        print("[5] ✓ Stroke drawn by Player 1")

        # Allow realtime broadcast to propagate to Player 2
        page2.wait_for_timeout(3_000)

        stroke_count = page2.evaluate("window._strokeCount")
        assert stroke_count > 0, (
            f"Player 2 received 0 strokes — Supabase Realtime broadcast may not be working. "
            f"Check that schema.sql was applied and realtime is enabled."
        )
        print(f"[5] ✓ Player 2 received {stroke_count} stroke segment(s) via Realtime")

        # ── Step 6: Player 2 guesses correctly ───────────────────────────────
        print(f"[6] Player 2 guessing '{chosen_word}'...")
        page2.fill("#chat-input", chosen_word)
        page2.press("#chat-input", "Enter")

        # Both pages should show a correct-guess message (li.correct)
        page1.wait_for_selector("#chat-messages li.correct", timeout=SUPABASE_TIMEOUT)
        page2.wait_for_selector("#chat-messages li.correct", timeout=SUPABASE_TIMEOUT)
        print("[6] ✓ Correct-guess message visible on both clients")

        # ── Step 7: Score updated for Player 2 ───────────────────────────────
        page2.wait_for_timeout(2_000)
        # Score appears in the scoreboard sidebar; grab all scores
        score_items = page2.locator("#scoreboard-list li").all()
        scores_text = [li.inner_text() for li in score_items]
        print(f"[7] Scoreboard: {scores_text}")

        # GuessBot should have a score > 0 somewhere in the list
        guessbot_line = next((s for s in scores_text if "GuessBot" in s), None)
        assert guessbot_line is not None, "GuessBot not found in scoreboard"
        # Extract numeric score — expect something like "GuessBot  75"
        nums = [int(t) for t in guessbot_line.split() if t.isdigit()]
        assert nums and nums[0] > 0, f"GuessBot score not > 0: {guessbot_line}"
        print(f"[7] ✓ GuessBot score: {nums[0]} points")

        browser.close()
        print("\n✅ ALL ASSERTIONS PASSED — real-time multiplayer is working!")


if __name__ == "__main__":
    # Allow running directly: python test_multiplayer.py
    pytest.main([__file__, "-v", "-s"])
