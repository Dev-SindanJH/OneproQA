-- =====================================================================
-- GA4 수집(ga-sync Edge Function) 설정
--
-- [A] 적용 완료 (마이그레이션 ga_sync_functions)
--   ga_sync_runs.property_time_zone 열, 토큰 확인 함수, Edge Function 호출 함수
--
-- [B] 직접 실행 필요 — Supabase 대시보드 SQL 편집기에서 맨 아래 [B] 블록 실행
--   B-1. 호출 토큰을 Vault(ga_sync_token)에 만든다. 값은 DB 안에서만 생성·사용된다
--   B-2. 매일 06:00 KST(21:00 UTC) 예약 작업
--   GA_SERVICE_ACCOUNT_JSON, GA_PROPERTY_ID 시크릿을 먼저 넣은 뒤 실행하는 것을 권장
--
-- 페이지(anon)·로그인 사용자는 두 함수를 실행할 수 없다.
--
-- 수동 실행 (SQL 편집기):
--   select public.ga_trigger_sync();                              -- 최근 4일 ~ 어제
--   select public.ga_trigger_sync('2025-11-01', 'yesterday');     -- 과거 채우기
--   select * from public.ga_sync_runs order by id desc limit 5;   -- 결과 확인
-- 예약 끄기:  select cron.unschedule('ga-sync-daily');
-- =====================================================================

-- ---------------------------------------------------------------- [A] 적용됨
alter table public.ga_sync_runs add column if not exists property_time_zone text;

create or replace function public.ga_check_sync_token(p_token text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select coalesce(length(p_token) > 0, false) and exists (
        select 1 from vault.decrypted_secrets
        where name = 'ga_sync_token' and decrypted_secret = p_token
    );
$$;
revoke execute on function public.ga_check_sync_token(text) from public, anon, authenticated;
grant execute on function public.ga_check_sync_token(text) to service_role;

create extension if not exists pg_net with schema extensions;

create or replace function public.ga_trigger_sync(p_from text default null, p_to text default null)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_token text;
    v_body jsonb := '{}'::jsonb;
begin
    select decrypted_secret into v_token from vault.decrypted_secrets where name = 'ga_sync_token';
    if v_token is null then
        raise exception 'Vault 에 ga_sync_token 이 없습니다';
    end if;
    if p_from is not null then v_body := v_body || jsonb_build_object('from', p_from); end if;
    if p_to   is not null then v_body := v_body || jsonb_build_object('to', p_to); end if;
    return net.http_post(
        url := 'https://lhahvxtirwofvptqdheq.supabase.co/functions/v1/ga-sync',
        body := v_body,
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-ga-sync-token', v_token),
        timeout_milliseconds := 120000
    );
end $$;
revoke execute on function public.ga_trigger_sync(text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------- [B] 직접 실행
-- B-1. 호출 토큰
do $$
begin
    if not exists (select 1 from vault.secrets where name = 'ga_sync_token') then
        perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'ga_sync_token', 'ga-sync Edge Function 호출 토큰');
    end if;
end $$;

-- B-2. 매일 06:00 KST 예약 작업 (같은 이름이면 덮어씀)
create extension if not exists pg_cron;
select cron.schedule('ga-sync-daily', '0 21 * * *', $cron$select public.ga_trigger_sync()$cron$);
