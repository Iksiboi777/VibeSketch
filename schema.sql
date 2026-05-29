-- ============================================================================
-- VibeSketch — Supabase schema
-- Paste this whole file into the Supabase SQL editor and run it once.
-- ============================================================================
-- SECURITY TRADEOFF (hackathon, no-auth):
--   RLS is enabled but anon policies are fully permissive (select/insert/update
--   for everyone). This means a determined client could read rooms.current_word
--   directly. We accept this for the hackathon. The SECURE path is the Vercel
--   edge functions (api/guess.js, api/advance.js) which use the SERVICE ROLE key
--   to validate the word server-side, so the word never has to be trusted from
--   the client. supabase.js masks the word by default (word_masked) and only
--   the active drawer is shown the real word client-side.
-- ============================================================================

-- gen_random_uuid() lives in pgcrypto (already present on Supabase, but be safe).
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- rooms
-- ---------------------------------------------------------------------------
create table if not exists rooms (
  id            uuid primary key default gen_random_uuid(),
  code          text unique not null,
  status        text not null default 'lobby',   -- 'lobby' | 'drawing' | 'finished'
  host_id       uuid,
  current_round int not null default 0,
  total_rounds  int not null default 3,
  current_word  text,                            -- the committed word for this turn
  word_options  text[],                          -- 3 choices offered to the current drawer
  current_drawer uuid,                           -- player.id whose turn it is to draw
  drawer_order  int not null default 0,          -- draw_order of the current drawer
  round_end_at  timestamptz,
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- players
-- ---------------------------------------------------------------------------
create table if not exists players (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid references rooms(id) on delete cascade,
  username    text not null,
  score       int not null default 0,
  has_guessed boolean not null default false,
  draw_order  int,
  is_online   boolean not null default true,
  joined_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- messages (chat + guesses)
-- ---------------------------------------------------------------------------
create table if not exists messages (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid references rooms(id) on delete cascade,
  player_id  uuid references players(id) on delete cascade,
  content    text not null,
  is_correct boolean not null default false,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
create index if not exists idx_rooms_code        on rooms (code);
create index if not exists idx_players_room_id    on players (room_id);
create index if not exists idx_messages_room_id   on messages (room_id);

-- ---------------------------------------------------------------------------
-- Row Level Security — permissive anon policies (no-auth hackathon).
-- See SECURITY TRADEOFF note at top of file.
-- ---------------------------------------------------------------------------
alter table rooms    enable row level security;
alter table players  enable row level security;
alter table messages enable row level security;

-- rooms
drop policy if exists rooms_anon_select on rooms;
drop policy if exists rooms_anon_insert on rooms;
drop policy if exists rooms_anon_update on rooms;
create policy rooms_anon_select on rooms for select using (true);
create policy rooms_anon_insert on rooms for insert with check (true);
create policy rooms_anon_update on rooms for update using (true) with check (true);

-- players
drop policy if exists players_anon_select on players;
drop policy if exists players_anon_insert on players;
drop policy if exists players_anon_update on players;
create policy players_anon_select on players for select using (true);
create policy players_anon_insert on players for insert with check (true);
create policy players_anon_update on players for update using (true) with check (true);

-- messages
drop policy if exists messages_anon_select on messages;
drop policy if exists messages_anon_insert on messages;
drop policy if exists messages_anon_update on messages;
create policy messages_anon_select on messages for select using (true);
create policy messages_anon_insert on messages for insert with check (true);
create policy messages_anon_update on messages for update using (true) with check (true);

-- ---------------------------------------------------------------------------
-- Realtime: make postgres_changes fire for these tables.
-- (Wrapped so re-running the script doesn't error if already added.)
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    alter publication supabase_realtime add table rooms;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table players;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table messages;
  exception when duplicate_object then null;
  end;
end $$;
