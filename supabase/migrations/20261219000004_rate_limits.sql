-- =============================================================================
-- Quiz Management System — durable rate limiting
--
-- Serverless functions run in many isolated workers/instances, so an in-memory
-- counter cannot reliably enforce request limits. This table + security-definer
-- RPC keeps a shared fixed-window counter in PostgreSQL and is called by the
-- backend (service_role only) before sensitive write endpoints.
-- =============================================================================

create table if not exists public.rate_limits (
  key text primary key,
  count integer not null,
  reset_at timestamptz not null
);

alter table public.rate_limits enable row level security;
revoke all on table public.rate_limits from public, anon, authenticated;

create or replace function public.check_rate_limit(
  p_key text,
  p_limit integer,
  p_window_ms integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_row public.rate_limits%rowtype;
  v_retry integer;
begin
  if p_key is null or length(p_key) = 0 or length(p_key) > 300
     or p_limit is null or p_limit < 1 or p_limit > 10000
     or p_window_ms is null or p_window_ms < 1000 or p_window_ms > 86400000 then
    return jsonb_build_object('allowed', false, 'error', 'INVALID_ARGUMENTS', 'retry_after', 1);
  end if;

  insert into public.rate_limits as rl (key, count, reset_at)
  values (p_key, 1, v_now + make_interval(secs => (p_window_ms / 1000.0)::double precision))
  on conflict (key) do update
    set count = case when rl.reset_at <= v_now then 1 else rl.count + 1 end,
        reset_at = case when rl.reset_at <= v_now then excluded.reset_at else rl.reset_at end
  returning rl.* into v_row;

  if v_row.count > p_limit then
    v_retry := greatest(1, ceil(extract(epoch from (v_row.reset_at - v_now)))::int);
    return jsonb_build_object(
      'allowed', false,
      'limit', p_limit,
      'remaining', 0,
      'retry_after', v_retry
    );
  end if;

  -- Opportunistic cleanup of stale windows (cheap, only on a small fraction of calls).
  if random() < 0.01 then
    delete from public.rate_limits where reset_at <= v_now - interval '1 hour';
  end if;

  return jsonb_build_object(
    'allowed', true,
    'limit', p_limit,
    'remaining', greatest(p_limit - v_row.count, 0),
    'retry_after', 0
  );
end;
$$;

revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
