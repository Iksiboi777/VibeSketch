---
name: supabase-realtime
description: Set up Supabase Realtime for multiplayer browser games — broadcast channels for ephemeral events (canvas strokes) and postgres_changes for shared DB state (rooms, players, chat), including the publication + anon-RLS setup no-auth apps need.
---

# Supabase Realtime for Multiplayer

Two complementary mechanisms. Pick per data type:

| Mechanism | Use for | Persisted? | Latency |
| --- | --- | --- | --- |
| **Broadcast** | High-frequency ephemeral events: canvas strokes, cursors | No | Lowest (no DB write) |
| **postgres_changes** | Shared authoritative state: room status, scores, chat | Yes | DB round-trip |

## 1. One channel per room

```js
const channel = supabase.channel('room:' + roomId, {
  config: { broadcast: { self: false } } // don't echo your own strokes back
});
```

## 2. Broadcast — strokes (no DB write, zero persistence cost)

Sender:
```js
channel.send({ type: 'broadcast', event: 'stroke', payload: stroke });
```
Receiver:
```js
channel.on('broadcast', { event: 'stroke' }, (msg) => render(msg.payload));
```
The payload is relayed opaquely, so you can piggyback control events (e.g. a `{clear:true}` sentinel) on the same channel without a new event type.

## 3. postgres_changes — shared state

```js
channel.on('postgres_changes',
  { event: 'UPDATE', schema: 'public', table: 'rooms', filter: 'id=eq.' + roomId },
  (payload) => onState(payload.new));

channel.on('postgres_changes',
  { event: '*', schema: 'public', table: 'players', filter: 'room_id=eq.' + roomId },
  () => requeryPlayers()); // re-fetch ordered list on any change

channel.subscribe((status) => {
  if (status === 'SUBSCRIBED') pushInitialSnapshot(); // see gotcha #1
});
```

## 4. Required: add tables to the realtime publication

postgres_changes fire **only** for tables in the `supabase_realtime` publication:

```sql
alter publication supabase_realtime add table rooms, players, messages;
```

## 5. RLS for no-auth (anon) apps

Realtime respects RLS. For a hackathon with no login, enable RLS and add permissive anon policies so the anon key can read/write:

```sql
alter table rooms enable row level security;
create policy "anon all" on rooms for all to anon using (true) with check (true);
-- repeat for players, messages
```

## Gotchas

1. **No initial snapshot.** postgres_changes only fire on changes *after* subscribe. A client joining an in-progress room sees nothing until the next change. Fix: in the `SUBSCRIBED` callback, do a one-time `select` of current players + room state and feed it through the same handlers.
2. **Secret-column leakage.** `payload.new` carries the *entire* row to every subscriber whose RLS allows select. With permissive anon policies, a hidden column (e.g. `current_word`) is visible in devtools. Mitigate by (a) only surfacing a masked value in your app's state payload, and (b) validating the real value server-side in an Edge Function with the service-role key. Document the residual tradeoff.
3. **`broadcast.self`** defaults to echoing your own messages — set `self: false` so the drawer doesn't re-render their own strokes.
4. **Tear down** the previous channel (`supabase.removeChannel(channel)`) before re-subscribing to avoid duplicate handlers.
