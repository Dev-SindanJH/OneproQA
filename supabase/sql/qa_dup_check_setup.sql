-- =====================================================================
-- 검수 중복 AI 확인 (qa-dup-check Edge Function) 설정
--
-- 앱 검수 패널에서 [보내기]를 누르면 qa-dup-check 가 같은 빌드(번들)·같은 화면(씬)·이번 회차 검수 중
-- 같은 문제를 OpenAI 로 찾아 보여주고, 검수자가 직접 고른다.
--   - [이거랑 같아요]  → 새 검수를 만들지 않고 qa_same_reports 에 "같은 문제를 본 사람" 한 줄을 남긴다
--   - [다른 문제예요·보내기] → 평소처럼 새 검수. ai_dup_check.decision = 'different' (AI 판정 검증용)
-- 새 빌드에서 다시 나온 문제는 비교 대상이 아니라서 그대로 새 검수로 올라간다.
--
-- 적용 순서: 이 SQL 실행 → Edge Function 시크릿 등록 → 함수 배포 → 앱 빌드
-- (SQL 을 먼저 실행해야 한다. ai_dup_check 열이 없으면 '다른 문제예요'로 보내는 검수가
--  한 번 거절된 뒤 앱이 그 열을 빼고 다시 보낸다.)
--
-- Supabase 대시보드 SQL 편집기에서 전체를 한 번 실행한다. 여러 번 실행해도 안전하다.
-- =====================================================================

-- 1) AI 판정 기록 (검수자가 '다른 문제'를 골랐을 때만 채워진다)
--    { "decision": "different",
--      "candidates": [ { "id": "...", "reason": "..." } ],
--      "model": "...", "checked_at": "..." }
alter table public.qa_logs add column if not exists ai_dup_check jsonb;

-- 2) "같은 문제를 본 사람" 기록
create table if not exists public.qa_same_reports (
    id               uuid primary key default gen_random_uuid(),
    qa_log_id        uuid not null references public.qa_logs(id) on delete cascade,
    created_at       timestamptz not null default now(),
    user_name        text,
    profile_id       text,
    user_description text,   -- 검수자가 쓰던 내용 (보내지 않은 글)
    image_url        text,   -- 그때 찍은 캡처
    device_info      jsonb,
    ai_reason        text    -- AI 가 같다고 본 이유
);
create index if not exists qa_same_reports_qa_log_id_idx on public.qa_same_reports (qa_log_id);

-- 앱·QA 페이지가 쓰는 공개 키(anon)로 읽고 쓸 수 있게 한다. 수정·삭제는 막는다.
alter table public.qa_same_reports enable row level security;
drop policy if exists "qa_same_reports read" on public.qa_same_reports;
create policy "qa_same_reports read" on public.qa_same_reports
    for select to anon, authenticated using (true);
drop policy if exists "qa_same_reports insert" on public.qa_same_reports;
create policy "qa_same_reports insert" on public.qa_same_reports
    for insert to anon, authenticated with check (true);

-- 확인용
--   select l.id, l.user_description, count(r.id) as same_count
--   from qa_logs l join qa_same_reports r on r.qa_log_id = l.id
--   group by l.id order by same_count desc;
--   select id, user_name, ai_dup_check from qa_logs where ai_dup_check is not null order by created_at desc;
