-- =====================================================================
-- 알려진 오해 안내 (qa-dup-check 가 검수 보내기 전에 먼저 보여 주는 설명) 설정
--
-- "결제 화면 상품 이름이 한국어로 나와요"처럼 오류가 아닌데 같은 질문이 계속 올라오는 것을 여기 적어 두면,
-- 앱·QA 웹에서 검수를 보낼 때 qa-dup-check 가 같은 호출에서 함께 판정해 안내 창을 먼저 띄운다.
--   - [이 설명으로 해결됐어요] → 검수를 올리지 않고 qa_known_hits 에 decision = 'resolved' 를 남긴다
--   - [그래도 보낼게요]        → 평소처럼 검수를 올리고 ai_dup_check.known 에 어떤 안내를 봤는지 남긴다
--                                 (qa_known_hits 에도 decision = 'sent')
-- AI 는 보여 주기만 하고, 보낼지는 검수자가 정한다.
--
-- 항목은 QA 웹의 [오해 안내] 메뉴에서 추가·수정한다. 함수는 사용 중(active)인 항목 전체를
-- 지시문 바로 뒤에 붙여 보낸다 (매번 같은 앞부분이라 OpenAI 프롬프트 캐싱으로 싸게 처리된다).
--
-- 적용 순서: 이 SQL 실행 → qa-dup-check 재배포 → 앱 빌드 / QA 웹 반영
-- Supabase 대시보드 SQL 편집기에서 전체를 한 번 실행한다. 여러 번 실행해도 안전하다.
-- =====================================================================

-- 1) 오해 안내 항목
create table if not exists public.qa_known_answers (
    id          uuid primary key default gen_random_uuid(),
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    created_by  text,
    title       text not null,     -- 짧은 이름 (예: 결제 화면 상품 이름·가격은 스토어 값)
    scene       text,              -- 해당 씬 (없으면 어느 화면이든)
    popup       text,              -- 해당 팝업 (없으면 씬 전체)
    target      text not null,     -- AI 가 고를 범위: 어느 요소의 어떤 증상인지 (좁게 쓸수록 오판이 적다)
    explanation text not null,     -- 검수자에게 보여 줄 설명
    example_ids text[] not null default '{}',  -- 이 오해로 올라왔던 검수 id (참고용)
    active      boolean not null default true
);

-- 2) 안내를 본 기록 (몇 번 같은 질문을 막았는지)
create table if not exists public.qa_known_hits (
    id               uuid primary key default gen_random_uuid(),
    created_at       timestamptz not null default now(),
    known_id         uuid not null references public.qa_known_answers(id) on delete cascade,
    decision         text not null check (decision in ('resolved', 'sent')),
    source           text,          -- app / web
    qa_log_id        uuid,          -- QA 웹에서 이미 있는 검수를 고치다 안내를 본 경우
    user_name        text,
    user_description text,          -- 검수자가 쓰던 내용
    image_url        text,
    current_scene    text,
    current_popup    text,
    device_info      jsonb,
    ai_reason        text           -- AI 가 이 안내에 해당한다고 본 이유
);
create index if not exists qa_known_hits_known_id_idx on public.qa_known_hits (known_id);

-- 앱·QA 웹이 쓰는 공개 키(anon)로 쓴다. 항목은 QA 웹에서 추가·수정, 기록은 추가만.
alter table public.qa_known_answers enable row level security;
drop policy if exists "qa_known_answers read" on public.qa_known_answers;
create policy "qa_known_answers read" on public.qa_known_answers
    for select to anon, authenticated using (true);
drop policy if exists "qa_known_answers insert" on public.qa_known_answers;
create policy "qa_known_answers insert" on public.qa_known_answers
    for insert to anon, authenticated with check (true);
drop policy if exists "qa_known_answers update" on public.qa_known_answers;
create policy "qa_known_answers update" on public.qa_known_answers
    for update to anon, authenticated using (true) with check (true);

alter table public.qa_known_hits enable row level security;
drop policy if exists "qa_known_hits read" on public.qa_known_hits;
create policy "qa_known_hits read" on public.qa_known_hits
    for select to anon, authenticated using (true);
drop policy if exists "qa_known_hits insert" on public.qa_known_hits;
create policy "qa_known_hits insert" on public.qa_known_hits
    for insert to anon, authenticated with check (true);

-- 3) 첫 항목: 결제 화면 상품 이름·가격 (2026-12-09, 5ff55b29 · ab6c91f2)
insert into public.qa_known_answers (title, scene, popup, target, explanation, example_ids, created_by)
select
    '결제 화면 상품 이름·가격은 스토어 값',
    'InAppPurchaseScene',
    null,
    '결제(인앱 구매) 화면 상품 카드의 상품 이름(예: "12개월 이용권")이나 가격·통화(예: "169,000원")가 앱 언어 설정과 다른 언어·통화로 보인다는 검수. 같은 화면이라도 상품 카드 밖의 고정 문구(제목, 안내문, 버튼 글자, "月あたり" 같은 앱이 붙이는 글자)가 번역 안 된 것은 해당하지 않는다.',
    '결제 화면의 상품 이름과 가격은 앱이 번역하는 글자가 아니라, 구글 플레이·앱스토어에 등록한 상품 정보를 스토어가 그대로 내려 준 값이에요. 스토어 계정 기준으로 나오기 때문에 한국 계정 기기에서는 앱 언어를 일본어·영어로 바꿔도 한국어 이름과 원화 가격이 보여요. 앱에서 고칠 수 있는 부분이 아니라서 오류가 아니에요.',
    array['5ff55b29-5cda-4868-9ba1-fae208526d9c', 'ab6c91f2-8d86-4583-b096-53b5e3eeec28'],
    '김재혁'
where not exists (select 1 from public.qa_known_answers where title = '결제 화면 상품 이름·가격은 스토어 값');

-- 확인용
--   select k.title, h.decision, count(*) from qa_known_hits h join qa_known_answers k on k.id = h.known_id
--   group by 1, 2 order by 1, 2;
--   select id, user_name, ai_dup_check->'known' from qa_logs where ai_dup_check ? 'known' order by created_at desc;
