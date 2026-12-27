-- Local Windows helper pairing for Instagram browser sessions.
-- Run in the reeldata-sessions Supabase project (not reeldata-platform).
create table if not exists public.instagram_local_pairings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  code_hash text not null unique,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'completed', 'failed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists instagram_local_pairings_user_created_idx
  on public.instagram_local_pairings (user_id, created_at desc);

alter table public.instagram_local_pairings enable row level security;
-- No client policies: only the backend service-role key may access this table.


-- Scoped bearer token for the paired Windows Local Helper worker.
-- The raw token is returned once by the pairing completion endpoint; only its
-- SHA-256 hash is persisted in the sessions project.
alter table public.instagram_local_pairings
  add column if not exists helper_token_hash text unique,
  add column if not exists helper_last_seen_at timestamptz;
