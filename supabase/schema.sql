create table if not exists public.navigation_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  data jsonb not null default '{"points":[],"routes":[],"tracks":[]}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint navigation_sessions_data_shape check (
    jsonb_typeof(data) = 'object'
    and jsonb_typeof(data->'points') = 'array'
    and jsonb_typeof(data->'routes') = 'array'
    and jsonb_typeof(data->'tracks') = 'array'
  )
);

alter table public.navigation_sessions enable row level security;

drop policy if exists "Users can read their own sessions" on public.navigation_sessions;
create policy "Users can read their own sessions"
  on public.navigation_sessions for select to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can create their own sessions" on public.navigation_sessions;
create policy "Users can create their own sessions"
  on public.navigation_sessions for insert to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update their own sessions" on public.navigation_sessions;
create policy "Users can update their own sessions"
  on public.navigation_sessions for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete their own sessions" on public.navigation_sessions;
create policy "Users can delete their own sessions"
  on public.navigation_sessions for delete to authenticated
  using (auth.uid() = user_id);

grant select, insert, update, delete on public.navigation_sessions to authenticated;

create or replace function public.set_navigation_session_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists navigation_sessions_updated_at on public.navigation_sessions;
create trigger navigation_sessions_updated_at
  before update on public.navigation_sessions
  for each row execute function public.set_navigation_session_updated_at();
