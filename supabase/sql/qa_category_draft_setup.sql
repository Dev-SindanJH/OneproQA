-- =====================================================================
-- 검수 종류 선택 + AI 초안 (앱 검수 보내기 개편, 2026-12-01)
--
-- 앱에서 [검수 보내기]를 누르면 먼저 검수 종류(글자 / 디자인 / 동작·에러 / 의견·질문)와
-- 세부 항목을 고른다. 글자·디자인은 캡처에 문제 위치를 표시하고, 동작·에러는 최근 앱 기록을 붙여
-- qa-dup-check(mode: draft)가 검수 내용 초안을 쓴다. 검수자는 초안을 그대로 보내거나 고쳐서 보낸다.
-- '직접 쓸게요'를 고르면 종류 없이 예전처럼 쓴다.
--
-- category    : 'text' | 'design' | 'behavior' | 'opinion' (직접 작성은 null)
-- subcategory : 고른 세부 항목 이름 (예: '넘침·겹침·잘림')
-- ai_draft    : AI 가 쓴 초안 원문. user_description 과 비교하면 검수자가 얼마나 고쳤는지 알 수 있다
--
-- 이 SQL 을 실행하기 전 앱이 보내면, 이 칸들 때문에 거절된 검수는 앱이 이 칸들을 빼고 다시 보낸다.
-- Supabase 대시보드 SQL 편집기에서 전체를 한 번 실행한다. 여러 번 실행해도 안전하다.
-- =====================================================================

alter table public.qa_logs add column if not exists category text;
alter table public.qa_logs add column if not exists subcategory text;
alter table public.qa_logs add column if not exists ai_draft text;

create index if not exists qa_logs_category_idx on public.qa_logs (category);

-- 확인용
--   select category, subcategory, count(*) from qa_logs where category is not null group by 1, 2 order by 3 desc;
--   -- 초안을 그대로 보낸 비율
--   select count(*) filter (where ai_draft = user_description) as as_is, count(*) as total
--   from qa_logs where ai_draft is not null;
