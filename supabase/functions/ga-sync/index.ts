// =====================================================================
// ga-sync: GA4 Data API → Supabase ga_* 테이블 적재
//
// 호출: POST /functions/v1/ga-sync  (헤더 x-ga-sync-token 필수)
//   본문(선택) { "from": "2025-11-01", "to": "yesterday" }
//   from/to 생략 시 "4daysAgo" ~ "yesterday" (늦게 확정되는 최근 며칠을 다시 덮어씀)
//   날짜는 YYYY-MM-DD 또는 GA 상대 날짜(today, yesterday, NdaysAgo). 기준 시간대는 GA 속성 시간대
//
// 평소에는 pg_cron 이 public.ga_trigger_sync() 로 매일 호출한다 (supabase/sql/ga_sync_setup.sql)
// 과거 데이터 채우기: SQL 편집기에서  select public.ga_trigger_sync('2025-11-01', 'yesterday');
//
// 필요한 Edge Function Secret
//   GA_SERVICE_ACCOUNT_JSON : 서비스 계정 JSON 키 파일 내용 전체
//   GA_PROPERTY_ID          : GA4 속성 ID (숫자)
// 호출 토큰은 Vault 의 ga_sync_token 과 비교한다 (public.ga_check_sync_token)
// =====================================================================

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const GA_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const GA_API = "https://analyticsdata.googleapis.com/v1beta";
const PAGE_LIMIT = 100000;
const UPSERT_CHUNK = 1000;
const DATE_RE = /^(\d{4}-\d{2}-\d{2}|today|yesterday|\d{1,4}daysAgo)$/;

type ServiceAccount = { client_email: string; private_key: string };
type GaRow = { dimensionValues: { value: string }[]; metricValues: { value: string }[] };

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // 1) 호출 토큰 확인
  const token = req.headers.get("x-ga-sync-token") ?? "";
  const { data: ok, error: tokenErr } = await supabase.rpc("ga_check_sync_token", { p_token: token });
  if (tokenErr) return json({ error: "token check failed" }, 500);
  if (ok !== true) return json({ error: "unauthorized" }, 401);

  // 2) 기간
  let body: { from?: string; to?: string } = {};
  try { body = await req.json(); } catch { /* 본문 없음 */ }
  const from = body.from ?? "4daysAgo";
  const to = body.to ?? "yesterday";
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return json({ error: "from/to 는 YYYY-MM-DD, today, yesterday, NdaysAgo 중 하나" }, 400);
  }

  // 3) 실행 기록 시작
  const { data: run, error: runErr } = await supabase
    .from("ga_sync_runs").insert({ status: "running", message: `요청 범위 ${from} ~ ${to}` })
    .select("id").single();
  if (runErr) return json({ error: "run insert failed: " + runErr.message }, 500);

  try {
    const saRaw = Deno.env.get("GA_SERVICE_ACCOUNT_JSON");
    const propertyId = (Deno.env.get("GA_PROPERTY_ID") ?? "").trim();
    if (!saRaw) throw new Error("Edge Function Secret GA_SERVICE_ACCOUNT_JSON 이 설정되지 않았습니다.");
    if (!/^\d+$/.test(propertyId)) throw new Error("Edge Function Secret GA_PROPERTY_ID 가 없거나 숫자가 아닙니다.");
    const sa = JSON.parse(saRaw) as ServiceAccount;
    const accessToken = await getAccessToken(sa);

    const dateRanges = [{ startDate: from, endDate: to }];
    const [daily, hourly, version] = await Promise.all([
      runReportAll(propertyId, accessToken, {
        dateRanges, dimensions: [{ name: "date" }], metrics: [{ name: "activeUsers" }],
      }),
      runReportAll(propertyId, accessToken, {
        dateRanges, dimensions: [{ name: "date" }, { name: "hour" }], metrics: [{ name: "activeUsers" }],
      }),
      runReportAll(propertyId, accessToken, {
        dateRanges, dimensions: [{ name: "date" }, { name: "appVersion" }],
        metrics: [{ name: "activeUsers" }, { name: "userEngagementDuration" }],
      }),
    ]);

    const syncedAt = new Date().toISOString();
    const dailyRows = daily.rows.map((r) => ({
      date: gaDate(r.dimensionValues[0].value),
      active_users: int(r.metricValues[0].value),
      synced_at: syncedAt,
    }));
    const hourlyRows = hourly.rows.map((r) => ({
      date: gaDate(r.dimensionValues[0].value),
      hour: int(r.dimensionValues[1].value),
      active_users: int(r.metricValues[0].value),
      synced_at: syncedAt,
    }));
    const versionRows = version.rows.map((r) => ({
      date: gaDate(r.dimensionValues[0].value),
      app_version: r.dimensionValues[1].value || "(not set)",
      active_users: int(r.metricValues[0].value),
      engagement_seconds: int(r.metricValues[1].value),
      synced_at: syncedAt,
    }));

    await upsertChunks(supabase, "ga_daily_active_users", dailyRows, "date");
    await upsertChunks(supabase, "ga_hourly_active_users", hourlyRows, "date,hour");
    await upsertChunks(supabase, "ga_version_engagement", versionRows, "date,app_version");

    const dates = dailyRows.map((r) => r.date).sort();
    const timeZone = daily.timeZone ?? hourly.timeZone ?? null;
    const written = dailyRows.length + hourlyRows.length + versionRows.length;
    const message = `일별 ${dailyRows.length} · 시간별 ${hourlyRows.length} · 버전별 ${versionRows.length}행`
      + (timeZone && timeZone !== "Asia/Seoul" ? ` · 주의: GA 속성 시간대가 ${timeZone} 입니다` : "");

    await supabase.from("ga_sync_runs").update({
      status: "success",
      finished_at: new Date().toISOString(),
      date_from: dates[0] ?? null,
      date_to: dates[dates.length - 1] ?? null,
      rows_written: written,
      property_time_zone: timeZone,
      message,
    }).eq("id", run.id);

    return json({ ok: true, run_id: run.id, from: dates[0] ?? null, to: dates[dates.length - 1] ?? null, rows: written, timeZone });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[ga-sync]", message);
    await supabase.from("ga_sync_runs").update({
      status: "error", finished_at: new Date().toISOString(), message: message.slice(0, 1000),
    }).eq("id", run.id);
    return json({ ok: false, run_id: run.id, error: message }, 500);
  }
});

// ------------------------------------------------------------- GA4 Data API
async function runReportAll(propertyId: string, accessToken: string, request: Record<string, unknown>) {
  const rows: GaRow[] = [];
  let timeZone: string | undefined;
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const res = await fetch(`${GA_API}/properties/${propertyId}:runReport`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, limit: PAGE_LIMIT, offset, keepEmptyRows: false }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GA runReport 실패 (${res.status}): ${data?.error?.message ?? res.statusText}`);
    timeZone ??= data?.metadata?.timeZone;
    const page: GaRow[] = data.rows ?? [];
    rows.push(...page);
    const total = Number(data.rowCount ?? 0);
    if (page.length < PAGE_LIMIT || rows.length >= total) break;
  }
  return { rows, timeZone };
}

// 서비스 계정 JWT(RS256)를 서명해 OAuth 액세스 토큰으로 교환
async function getAccessToken(sa: ServiceAccount): Promise<string> {
  if (!sa?.client_email || !sa?.private_key) throw new Error("서비스 계정 JSON 에 client_email/private_key 가 없습니다.");
  const now = Math.floor(Date.now() / 1000);
  const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({
    iss: sa.client_email,
    scope: GA_SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  })}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(sig)}`,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Google 토큰 발급 실패 (${res.status}): ${data.error_description ?? data.error ?? res.statusText}`);
  }
  return data.access_token as string;
}

// ------------------------------------------------------------- 유틸
async function upsertChunks(supabase: SupabaseClient, table: string, rows: Record<string, unknown>[], onConflict: string) {
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const { error } = await supabase.from(table).upsert(rows.slice(i, i + UPSERT_CHUNK), { onConflict });
    if (error) throw new Error(`${table} 저장 실패: ${error.message}`);
  }
}

function gaDate(v: string): string { return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`; }
function int(v: string): number { return Math.round(Number(v) || 0); }
function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
