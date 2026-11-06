// =====================================================================
// 접속 분석 탭 (GA4)
// - 데이터: Supabase ga_daily_active_users / ga_hourly_active_users /
//           ga_version_engagement / ga_sync_runs (페이지는 읽기만 한다)
// - 적재: GA4 Data API → Supabase Edge Function 예약 작업 (연동 예정)
// - DB가 비어 있으면 GA 분석 문서(2026-11-06 작성)의 요약값을 '샘플'로 보여준다
// - script.js 의 supabaseClient, escapeHtml 사용
// =====================================================================

const GA_SAMPLE = {
    from: '2026-10-25',
    to: '2026-11-05',
    // 문서 1장: 시간대별 평일/주말 평균 (7~22시만 있음)
    hours: [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
    weekdayAvg: [769, 1013, 533, 497, 446, 504, 589, 519, 562, 744, 980, 1343, 1965, 1688, 1185, 531],
    weekendAvg: [348, 761, 950, 947, 844, 793, 741, 678, 660, 660, 710, 785, 1186, 870, 660, 363],
    // 문서 2장: 날짜별 하루 사용자와 19시 활성 사용자
    daily: [
        ['2026-10-25', 6662, 1228], ['2026-10-26', 7848, 2064], ['2026-10-27', 7968, 1969],
        ['2026-10-28', 7535, 1783], ['2026-10-29', 7624, 1798], ['2026-10-30', 7218, 1569],
        ['2026-10-31', 6421, 1077], ['2026-11-01', 6956, 1254], ['2026-11-02', 8234, 2289],
        ['2026-11-03', 8496, 2093], ['2026-11-04', 8546, 2157], ['2026-11-05', 8668, 1960],
    ].map(([date, users, h19]) => ({ date, users, h19 })),
    // 문서 3장: 버전별 활성 사용자당 평균 참여 시간(분) 범위
    versions: [
        { version: '3.1.4', min: 17, max: 19 },
        { version: '3.2.0', min: 22, max: 24 },
    ],
};

const GA_DOW = ['일', '월', '화', '수', '목', '금', '토'];
const GA_DOW_ORDER = [1, 2, 3, 4, 5, 6, 0]; // 히트맵 행 순서: 월~일
const GA_SERIES_VARS = ['var(--ga-s1)', 'var(--ga-s2)', 'var(--ga-s3)', 'var(--ga-s4)'];
// 순차 램프 (파랑 한 색, 연함→진함). 다크는 어두운 쪽이 '0'에 가깝게 따로 고른 단계
const GA_RAMP_LIGHT = ['#e3eefc', '#b7d3f6', '#6da7ec', '#2a78d6', '#1c5cab', '#0d366b'];
const GA_RAMP_DARK = ['#141d2c', '#184f95', '#256abf', '#3987e5', '#86b6ef', '#cde2fb'];

const gaState = {
    loaded: false,
    loading: false,
    mode: 'sample', // 'sample' | 'live'
    rangeDays: 28,
    data: null,
    lastRun: null,
    lastTimeZone: null,
};

// ---------------------------------------------------------------- 로드
async function loadGaAnalytics(force) {
    if (gaState.loading) return;
    if (gaState.loaded && !force) { _gaRenderAll(); return; }
    gaState.loading = true;
    _gaShow('loading');
    try {
        const [latestRes, runRes, tzRes] = await Promise.all([
            supabaseClient.from('ga_daily_active_users').select('date').order('date', { ascending: false }).limit(1),
            supabaseClient.from('ga_sync_runs').select('*').order('started_at', { ascending: false }).limit(1),
            supabaseClient.from('ga_sync_runs').select('property_time_zone').eq('status', 'success')
                .not('property_time_zone', 'is', null).order('started_at', { ascending: false }).limit(1),
        ]);
        if (latestRes.error) throw latestRes.error;
        if (runRes.error) throw runRes.error;
        if (tzRes.error) throw tzRes.error;
        gaState.lastRun = (runRes.data || [])[0] || null;
        gaState.lastTimeZone = ((tzRes.data || [])[0] || {}).property_time_zone || null;

        const latest = (latestRes.data || [])[0];
        if (!latest) {
            gaState.mode = 'sample';
            gaState.data = _gaBuildSample();
        } else {
            gaState.mode = 'live';
            const since = gaState.rangeDays ? _gaAddDays(latest.date, -(gaState.rangeDays - 1)) : null;
            const [daily, hourly, versions] = await Promise.all([
                _gaFetchAll('ga_daily_active_users', 'date,active_users', since, ['date']),
                _gaFetchAll('ga_hourly_active_users', 'date,hour,active_users', since, ['date', 'hour']),
                _gaFetchAll('ga_version_engagement', 'date,app_version,active_users,engagement_seconds', since, ['date', 'app_version']),
            ]);
            gaState.data = _gaBuildLive(daily, hourly, versions);
        }
        gaState.loaded = true;
        _gaShow('content');
        _gaRenderAll();
    } catch (e) {
        console.error('[접속 분석] 로드 실패', e);
        _gaShow('empty', `접속 분석 데이터를 불러오지 못했습니다.<br><span class="text-xs">${escapeHtml(e.message || String(e))}</span>`);
    } finally {
        gaState.loading = false;
    }
}

function onGaRangeChange() {
    const v = document.getElementById('ga-range').value;
    gaState.rangeDays = v === 'all' ? 0 : Number(v);
    loadGaAnalytics(true);
}

async function _gaFetchAll(table, cols, since, orderCols) {
    const PAGE = 1000;
    let out = [];
    for (let from = 0; ; from += PAGE) {
        let q = supabaseClient.from(table).select(cols);
        if (since) q = q.gte('date', since);
        orderCols.forEach(c => { q = q.order(c); });
        const { data, error } = await q.range(from, from + PAGE - 1);
        if (error) throw error;
        out = out.concat(data || []);
        if (!data || data.length < PAGE) break;
    }
    return out;
}

function _gaShow(which, html) {
    document.getElementById('ga-loading').classList.toggle('hidden', which !== 'loading');
    document.getElementById('ga-content').classList.toggle('hidden', which !== 'content');
    const empty = document.getElementById('ga-empty');
    empty.classList.toggle('hidden', which !== 'empty');
    if (which === 'empty') empty.innerHTML = html || '';
}

// ---------------------------------------------------------------- 데이터 가공
function _gaDow(dateStr) { return new Date(dateStr + 'T00:00:00Z').getUTCDay(); }
function _gaIsWeekend(dateStr) { const d = _gaDow(dateStr); return d === 0 || d === 6; }
function _gaAddDays(dateStr, n) {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}
function _gaMean(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null; }

function _gaBuildSample() {
    const s = GA_SAMPLE;
    return {
        from: s.from,
        to: s.to,
        hours: s.hours,
        weekdayAvg: s.weekdayAvg,
        weekendAvg: s.weekendAvg,
        daily: s.daily,
        heat: null,
        versionLines: null,
        versionRanges: s.versions,
    };
}

function _gaBuildLive(dailyRows, hourlyRows, versionRows) {
    // 날짜 → 24칸 시간대 배열 (GA는 0명인 칸을 보내지 않으므로 0으로 채움)
    const byDate = new Map();
    hourlyRows.forEach(r => {
        if (!byDate.has(r.date)) byDate.set(r.date, new Array(24).fill(0));
        byDate.get(r.date)[r.hour] = r.active_users;
    });
    const hourDates = [...byDate.keys()].sort();

    const hours = Array.from({ length: 24 }, (_, h) => h);
    const avgFor = pred => hours.map(h => {
        const vals = hourDates.filter(pred).map(d => byDate.get(d)[h]);
        return vals.length ? Math.round(_gaMean(vals)) : null;
    });

    // 요일×시간 평균
    const heat = {};
    GA_DOW_ORDER.forEach(dow => {
        const ds = hourDates.filter(d => _gaDow(d) === dow);
        heat[dow] = { n: ds.length, values: hours.map(h => ds.length ? _gaMean(ds.map(d => byDate.get(d)[h])) : null) };
    });

    const daily = dailyRows.map(r => ({
        date: r.date,
        users: r.active_users,
        h19: byDate.has(r.date) ? byDate.get(r.date)[19] : null,
    }));

    // 버전별 평균 참여 시간: 기간 내 활성 사용자 합 상위 4개 버전만
    const totals = new Map();
    versionRows.forEach(r => totals.set(r.app_version, (totals.get(r.app_version) || 0) + r.active_users));
    const topVersions = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v]) => v)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const vDates = [...new Set(versionRows.map(r => r.date))].sort();
    const vIndex = new Map(versionRows.map(r => [r.date + '|' + r.app_version, r]));
    const versionLines = topVersions.length ? {
        dates: vDates,
        series: topVersions.map(v => ({
            name: v,
            values: vDates.map(d => {
                const r = vIndex.get(d + '|' + v);
                return r && r.active_users > 0 ? Math.round(r.engagement_seconds / r.active_users / 6) / 10 : null;
            }),
        })),
        otherCount: Math.max(0, totals.size - topVersions.length),
    } : null;

    const allDates = [...new Set([...daily.map(d => d.date), ...hourDates])].sort();
    return {
        from: allDates[0],
        to: allDates[allDates.length - 1],
        hours,
        weekdayAvg: avgFor(d => !_gaIsWeekend(d)),
        weekendAvg: avgFor(d => _gaIsWeekend(d)),
        daily,
        heat: hourDates.length ? heat : null,
        versionLines,
        versionRanges: null,
    };
}

// ---------------------------------------------------------------- 렌더
function _gaRenderAll() {
    const d = gaState.data;
    if (!d) return;
    const rangeSel = document.getElementById('ga-range');
    rangeSel.disabled = gaState.mode === 'sample';
    _gaRenderSourceBar(d);
    _gaRenderKpis(d);
    // 숨겨진 상태에선 폭이 0이라 그리지 않는다 (탭 진입 시 다시 호출됨)
    if (!document.getElementById('analytics').classList.contains('active')) return;
    _gaRenderHourly(d);
    _gaRenderHeat(d);
    _gaRenderDaily(d);
    _gaRenderVersions(d);
}

function _gaFmt(n) { return n == null ? '–' : Math.round(n).toLocaleString('ko-KR'); }
function _gaPct(n) { return n == null ? '–' : Math.round(n * 100) + '%'; }
function _gaMd(dateStr) { return `${Number(dateStr.slice(5, 7))}/${Number(dateStr.slice(8, 10))}`; }
function _gaKst(ts) {
    if (!ts) return '';
    return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts));
}

function _gaRenderSourceBar(d) {
    const el = document.getElementById('ga-source-bar');
    const days = Math.round((new Date(d.to) - new Date(d.from)) / 86400000) + 1;
    if (gaState.mode === 'sample') {
        el.innerHTML = `
            <span class="ga-badge ga-badge-sample"><i class="fas fa-flask mr-1"></i>샘플 데이터</span>
            <span>GA 연동 전이라 분석 문서(${d.from} ~ ${d.to}, ${days}일)의 요약값을 보여줍니다. 수집이 시작되면 실제 데이터로 자동 전환됩니다.</span>`;
        return;
    }
    const run = gaState.lastRun;
    let runHtml = '<span>수집 이력 없음</span>';
    if (run) {
        const label = { success: '성공', error: '실패', running: '진행 중' }[run.status] || run.status;
        runHtml = `<span>마지막 수집 ${escapeHtml(_gaKst(run.finished_at || run.started_at))}
            <span class="ga-badge ga-badge-${escapeHtml(run.status)}">${escapeHtml(label)}</span></span>`;
        if (run.status === 'error' && run.message) runHtml += `<span class="ga-run-error" title="${escapeHtml(run.message)}">${escapeHtml(run.message.slice(0, 80))}</span>`;
    }
    // 시간대: 마지막 성공 수집이 GA 응답에서 받아 둔 속성 시간대. 한국 시간이 아니면 시간대 차트가 밀려 보인다
    const tz = gaState.lastTimeZone;
    if (tz) {
        runHtml += tz === 'Asia/Seoul'
            ? `<span>GA 시간대 ${escapeHtml(tz)}</span>`
            : `<span class="ga-run-error" title="시간대별·요일별 차트가 한국 시간과 어긋납니다. GA 속성 설정에서 시간대를 확인하세요."><i class="fas fa-triangle-exclamation mr-1"></i>GA 시간대 ${escapeHtml(tz)} (한국 시간 아님)</span>`;
    }
    el.innerHTML = `
        <span class="ga-badge ga-badge-live"><i class="fas fa-circle mr-1" style="font-size:7px"></i>GA4</span>
        <span>${d.from} ~ ${d.to} (${days}일)</span>
        ${runHtml}`;
}

function _gaRenderKpis(d) {
    const wd = d.daily.filter(r => !_gaIsWeekend(r.date));
    const we = d.daily.filter(r => _gaIsWeekend(r.date));
    const ratio = rows => _gaMean(rows.filter(r => r.h19 != null && r.users > 0).map(r => r.h19 / r.users));
    const peak = arr => {
        let bi = -1;
        arr.forEach((v, i) => { if (v != null && (bi < 0 || v > arr[bi])) bi = i; });
        return bi < 0 ? null : { hour: d.hours[bi], value: arr[bi] };
    };
    const pw = peak(d.weekdayAvg), pe = peak(d.weekendAvg);
    const days = Math.round((new Date(d.to) - new Date(d.from)) / 86400000) + 1;
    const tiles = [
        { label: '평일 하루 평균 사용자', value: _gaFmt(_gaMean(wd.map(r => r.users))), sub: `주말 ${_gaFmt(_gaMean(we.map(r => r.users)))}명` },
        { label: '평일 피크 시간', value: pw ? `${pw.hour}시` : '–', sub: pw ? `평균 ${_gaFmt(pw.value)}명 · 주말 피크 ${pe ? pe.hour + '시' : '–'}` : '' },
        { label: '19시 접속 비율 (평일)', value: _gaPct(ratio(wd)), sub: `주말 ${_gaPct(ratio(we))} · 하루 사용자 중 19시 접속` },
        { label: '분석 기간', value: `${days}일`, sub: `${_gaMd(d.from)} ~ ${_gaMd(d.to)} · 평일 ${wd.length}일, 주말 ${we.length}일` },
    ];
    document.getElementById('ga-kpis').innerHTML = tiles.map(t => `
        <div class="bg-white rounded-xl border border-gray-100 shadow-sm px-5 py-4">
            <div class="ga-kpi-label">${t.label}</div>
            <div class="ga-kpi-value">${t.value}</div>
            <div class="ga-kpi-sub">${t.sub}</div>
        </div>`).join('');
}

function _gaRenderHourly(d) {
    const i19 = d.hours.indexOf(19);
    _gaLineChart(document.getElementById('ga-chart-hourly'), {
        xs: d.hours.map(h => `${h}시`),
        series: [
            { name: '평일', color: GA_SERIES_VARS[0], values: d.weekdayAvg },
            { name: '주말', color: GA_SERIES_VARS[1], values: d.weekendAvg },
        ],
        yFmt: _gaTick,
        valueFmt: v => `${_gaFmt(v)}명`,
        highlightIndex: i19 >= 0 ? i19 : null,
        highlightLabel: '19시',
        ariaLabel: '시간대별 평균 활성 사용자, 평일과 주말',
    });
}

function _gaRenderDaily(d) {
    const rows = d.daily;
    const el = document.getElementById('ga-chart-daily');
    _gaColumnChart(el, {
        xs: rows.map(r => _gaMd(r.date)),
        subs: rows.map(r => GA_DOW[_gaDow(r.date)]),
        weekend: rows.map(r => _gaIsWeekend(r.date)),
        values: rows.map(r => r.users),
        color: GA_SERIES_VARS[0],
        ariaLabel: '날짜별 하루 활성 사용자',
        tooltip: i => {
            const r = rows[i];
            return `<div class="ga-tt-title">${r.date} (${GA_DOW[_gaDow(r.date)]})</div>
                <div class="ga-tt-row"><span>하루 사용자</span><b>${_gaFmt(r.users)}명</b></div>
                <div class="ga-tt-row"><span>19시</span><b>${_gaFmt(r.h19)}명</b></div>
                <div class="ga-tt-row"><span>19시 비율</span><b>${r.h19 != null && r.users ? _gaPct(r.h19 / r.users) : '–'}</b></div>`;
        },
    });
    document.getElementById('ga-daily-table').innerHTML = `
        <table class="w-full text-sm ga-table">
            <thead><tr><th>날짜</th><th>요일</th><th class="text-right">하루 사용자</th><th class="text-right">19시</th><th class="text-right">19시 비율</th></tr></thead>
            <tbody>${rows.slice().reverse().map(r => `
                <tr class="${_gaIsWeekend(r.date) ? 'ga-row-weekend' : ''}">
                    <td>${r.date}</td><td>${GA_DOW[_gaDow(r.date)]}</td>
                    <td class="text-right">${_gaFmt(r.users)}</td>
                    <td class="text-right">${_gaFmt(r.h19)}</td>
                    <td class="text-right">${r.h19 != null && r.users ? _gaPct(r.h19 / r.users) : '–'}</td>
                </tr>`).join('')}</tbody>
        </table>`;
}

function _gaRenderHeat(d) {
    const el = document.getElementById('ga-chart-heat');
    if (!d.heat) {
        el.innerHTML = `<div class="ga-placeholder"><i class="fas fa-table-cells mb-2 block text-xl"></i>
            GA 연동 후 표시됩니다.<br><span class="text-xs">분석 문서에는 평일·주말 평균만 있고 요일별 시간대 값이 없어 샘플을 만들지 않았습니다.</span></div>`;
        return;
    }
    _gaHeatmap(el, d.heat, d.hours);
}

function _gaRenderVersions(d) {
    const el = document.getElementById('ga-chart-version');
    const legend = document.getElementById('ga-version-legend');
    const note = document.getElementById('ga-version-note');
    if (d.versionRanges) {
        legend.innerHTML = '';
        note.textContent = '분석 문서의 요약값(활성 사용자당 평균 참여 시간, 필터: 버전 3 이상·활성 사용자 1,000 초과)입니다.';
        el.innerHTML = `<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${d.versionRanges.map(v => `
            <div class="ga-version-card">
                <div class="ga-kpi-label">v${escapeHtml(v.version)}</div>
                <div class="ga-kpi-value">${v.min}~${v.max}<span class="ga-unit">분</span></div>
            </div>`).join('')}</div>`;
        return;
    }
    if (!d.versionLines) {
        legend.innerHTML = '';
        note.textContent = '';
        el.innerHTML = '<div class="ga-placeholder">이 기간의 앱 버전별 데이터가 없습니다.</div>';
        return;
    }
    const vl = d.versionLines;
    legend.innerHTML = _gaLegendHtml(vl.series.map((s, i) => ({ name: 'v' + s.name, color: GA_SERIES_VARS[i] })));
    note.textContent = '활성 사용자당 평균 참여 시간(분) = 참여 시간 합 ÷ 활성 사용자. 기간 내 사용자가 많은 상위 4개 버전만 표시'
        + (vl.otherCount ? ` (그 외 ${vl.otherCount}개 버전 제외).` : '.');
    _gaLineChart(el, {
        xs: vl.dates.map(_gaMd),
        titles: vl.dates,
        series: vl.series.map((s, i) => ({ name: 'v' + s.name, color: GA_SERIES_VARS[i], values: s.values })),
        yFmt: v => `${v}분`,
        valueFmt: v => `${v.toFixed(1)}분`,
        ariaLabel: '앱 버전별 활성 사용자당 평균 참여 시간',
    });
}

function _gaLegendHtml(items) {
    return items.map(it => `<span class="ga-legend-item"><span class="ga-legend-key" style="background:${it.color}"></span>${escapeHtml(it.name)}</span>`).join('');
}

// ---------------------------------------------------------------- 차트 공통
// 축 하나는 한 가지 표기만: 최댓값이 1만 이상이면 전부 K 단위
function _gaTick(v, yMax) {
    if ((yMax != null ? yMax : v) >= 10000) return (v / 1000).toLocaleString('ko-KR') + 'K';
    return v.toLocaleString('ko-KR');
}
function _gaNiceMax(max, count) {
    const raw = Math.max(max, 1) / (count || 4);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
    return { step, max: Math.ceil(Math.max(max, 1) / step) * step };
}
function _gaTooltip() {
    let tt = document.getElementById('ga-tooltip');
    if (!tt) {
        tt = document.createElement('div');
        tt.id = 'ga-tooltip';
        tt.className = 'ga-tooltip';
        tt.setAttribute('role', 'tooltip');
        document.body.appendChild(tt);
    }
    return tt;
}
function _gaShowTooltip(html, clientX, clientY) {
    const tt = _gaTooltip();
    tt.innerHTML = html;
    tt.style.display = 'block';
    const r = tt.getBoundingClientRect();
    let x = clientX + 14, y = clientY + 14;
    if (x + r.width > window.innerWidth - 8) x = clientX - r.width - 14;
    if (y + r.height > window.innerHeight - 8) y = clientY - r.height - 14;
    tt.style.left = x + 'px';
    tt.style.top = y + 'px';
}
function _gaHideTooltip() { const tt = document.getElementById('ga-tooltip'); if (tt) tt.style.display = 'none'; }

// 꺾은선: 2px 선, 끝점 r4 + 표면 링, 십자선 호버
function _gaLineChart(el, opt) {
    const W = el.clientWidth;
    if (!W) return;
    const H = opt.height || 260;
    const m = { l: 48, r: 56, t: 22, b: 30 };
    const n = opt.xs.length;
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const all = opt.series.flatMap(s => s.values).filter(v => v != null);
    const { step, max: yMax } = _gaNiceMax(all.length ? Math.max(...all) : 1, 4);
    const x = i => m.l + (n <= 1 ? iw / 2 : i * iw / (n - 1));
    const y = v => m.t + ih - (v / yMax) * ih;
    const colW = n <= 1 ? iw : iw / (n - 1);

    let s = `<svg width="${W}" height="${H}" class="ga-svg" role="img" aria-label="${escapeHtml(opt.ariaLabel || '')}">`;
    if (opt.highlightIndex != null) {
        const bw = Math.min(colW * 0.9, 48);
        s += `<rect x="${x(opt.highlightIndex) - bw / 2}" y="${m.t}" width="${bw}" height="${ih}" rx="4" class="ga-band"/>`;
        s += `<text x="${x(opt.highlightIndex)}" y="${m.t - 8}" text-anchor="middle" class="ga-band-label">${escapeHtml(opt.highlightLabel || '')}</text>`;
    }
    for (let v = 0; v <= yMax + 1e-9; v += step) {
        s += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="ga-grid"/>`;
        s += `<text x="${m.l - 8}" y="${y(v)}" text-anchor="end" dominant-baseline="middle" class="ga-tick">${opt.yFmt(Math.round(v * 100) / 100, yMax)}</text>`;
    }
    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(iw / 46))));
    opt.xs.forEach((lab, i) => {
        if (i % every !== 0 && i !== n - 1) return;
        if (i === n - 1 && i % every !== 0 && (i % every) < every / 2) return; // 마지막 라벨이 바로 앞과 겹치면 생략
        s += `<text x="${x(i)}" y="${H - 10}" text-anchor="middle" class="ga-tick">${escapeHtml(lab)}</text>`;
    });

    const ends = [];
    opt.series.forEach(se => {
        let d = '', pen = false, last = null;
        se.values.forEach((v, i) => {
            if (v == null) { pen = false; return; }
            d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
            pen = true;
            last = i;
        });
        if (d) s += `<path d="${d}" class="ga-line" style="stroke:${se.color}"/>`;
        if (last != null) ends.push({ se, i: last, v: se.values[last] });
    });
    ends.forEach(e => { s += `<circle cx="${x(e.i)}" cy="${y(e.v)}" r="4" class="ga-dot" style="fill:${e.se.color}"/>`; });
    // 끝 라벨: 서로 14px 이상 떨어져 있을 때만 (겹치면 범례·툴팁에 맡김)
    const sorted = ends.slice().sort((a, b) => y(a.v) - y(b.v));
    const fits = sorted.every((e, k) => k === 0 || y(e.v) - y(sorted[k - 1].v) >= 14);
    if (fits && ends.length <= 4) {
        ends.forEach(e => {
            s += `<text x="${x(e.i) + 9}" y="${y(e.v)}" dominant-baseline="middle" class="ga-end-label">${escapeHtml(e.se.name)}</text>`;
        });
    }

    s += `<g class="ga-hover" style="display:none"><line y1="${m.t}" y2="${m.t + ih}" class="ga-cross"/>`;
    opt.series.forEach(se => { s += `<circle r="4.5" class="ga-dot" style="fill:${se.color}"/>`; });
    s += `</g><rect x="${m.l - colW / 2}" y="${m.t}" width="${iw + colW}" height="${ih}" fill="transparent" class="ga-hit"/></svg>`;
    el.innerHTML = s;

    const svg = el.querySelector('svg');
    const hover = svg.querySelector('.ga-hover');
    const cross = hover.querySelector('line');
    const dots = hover.querySelectorAll('circle');
    const hit = svg.querySelector('.ga-hit');
    hit.addEventListener('mousemove', ev => {
        const px = ev.clientX - svg.getBoundingClientRect().left;
        const i = Math.max(0, Math.min(n - 1, n <= 1 ? 0 : Math.round((px - m.l) / colW)));
        hover.style.display = '';
        cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
        opt.series.forEach((se, k) => {
            const v = se.values[i];
            dots[k].style.display = v == null ? 'none' : '';
            if (v != null) { dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v)); }
        });
        const title = opt.titles ? opt.titles[i] : opt.xs[i];
        const rows = opt.series.map(se => `<div class="ga-tt-row"><span><span class="ga-legend-key" style="background:${se.color}"></span>${escapeHtml(se.name)}</span><b>${se.values[i] == null ? '–' : opt.valueFmt(se.values[i])}</b></div>`).join('');
        _gaShowTooltip(`<div class="ga-tt-title">${escapeHtml(title)}</div>${rows}`, ev.clientX, ev.clientY);
    });
    hit.addEventListener('mouseleave', () => { hover.style.display = 'none'; _gaHideTooltip(); });
}

// 세로 막대: 최대 24px, 위쪽만 4px 둥글게, 바닥 기준선 하나
function _gaColumnChart(el, opt) {
    const W = el.clientWidth;
    if (!W) return;
    const H = opt.height || 240;
    const n = opt.values.length;
    const showSub = n <= 31;
    const m = { l: 48, r: 16, t: 22, b: showSub ? 42 : 30 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const { step, max: yMax } = _gaNiceMax(Math.max(...opt.values, 1), 4);
    const band = iw / Math.max(n, 1);
    const bw = Math.max(2, Math.min(24, band * 0.62));
    const cx = i => m.l + band * (i + 0.5);
    const y = v => m.t + ih - (v / yMax) * ih;
    const base = m.t + ih;

    let s = `<svg width="${W}" height="${H}" class="ga-svg" role="img" aria-label="${escapeHtml(opt.ariaLabel || '')}">`;
    for (let v = 0; v <= yMax + 1e-9; v += step) {
        s += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="ga-grid"/>`;
        s += `<text x="${m.l - 8}" y="${y(v)}" text-anchor="end" dominant-baseline="middle" class="ga-tick">${_gaTick(v, yMax)}</text>`;
    }
    let maxI = 0;
    opt.values.forEach((v, i) => { if (v > opt.values[maxI]) maxI = i; });
    opt.values.forEach((v, i) => {
        const x0 = cx(i) - bw / 2, x1 = cx(i) + bw / 2, y0 = y(v);
        const r = Math.min(4, bw / 2, base - y0);
        s += `<path d="M${x0} ${base}V${y0 + r}Q${x0} ${y0} ${x0 + r} ${y0}H${x1 - r}Q${x1} ${y0} ${x1} ${y0 + r}V${base}Z" class="ga-bar" data-i="${i}" style="fill:${opt.color}"/>`;
    });
    // 최댓값 하나만 직접 라벨
    if (n) s += `<text x="${cx(maxI)}" y="${y(opt.values[maxI]) - 6}" text-anchor="middle" class="ga-value-label">${_gaFmt(opt.values[maxI])}</text>`;
    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(iw / 40))));
    opt.xs.forEach((lab, i) => {
        if (i % every !== 0) return;
        s += `<text x="${cx(i)}" y="${base + 16}" text-anchor="middle" class="ga-tick">${escapeHtml(lab)}</text>`;
        if (showSub) s += `<text x="${cx(i)}" y="${base + 31}" text-anchor="middle" class="ga-tick${opt.weekend[i] ? ' ga-tick-strong' : ''}">${escapeHtml(opt.subs[i])}</text>`;
    });
    opt.values.forEach((_, i) => {
        s += `<rect x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ih}" fill="transparent" class="ga-hit" data-i="${i}"/>`;
    });
    s += '</svg>';
    el.innerHTML = s;

    const svg = el.querySelector('svg');
    const bars = svg.querySelectorAll('.ga-bar');
    svg.querySelectorAll('.ga-hit').forEach(h => {
        const i = Number(h.dataset.i);
        h.addEventListener('mousemove', ev => {
            bars.forEach((b, k) => b.classList.toggle('ga-dim', k !== i));
            _gaShowTooltip(opt.tooltip(i), ev.clientX, ev.clientY);
        });
        h.addEventListener('mouseleave', () => { bars.forEach(b => b.classList.remove('ga-dim')); _gaHideTooltip(); });
    });
}

// 요일×시간 히트맵: 파랑 한 색 순차 램프, 칸 사이 2px 표면 간격
function _gaHeatmap(el, heat, hours) {
    const W = el.clientWidth;
    if (!W) return;
    const m = { l: 34, r: 8, t: 6, b: 24 };
    const cellH = 26;
    const H = m.t + cellH * 7 + m.b;
    const iw = W - m.l - m.r;
    const cw = iw / hours.length;
    const vals = GA_DOW_ORDER.flatMap(d => heat[d].values).filter(v => v != null);
    const vMax = vals.length ? Math.max(...vals) : 1;
    const vMin = vals.length ? Math.min(...vals) : 0;
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    const ramp = dark ? GA_RAMP_DARK : GA_RAMP_LIGHT;
    const color = v => _gaRampColor(ramp, vMax === vMin ? 1 : (v - vMin) / (vMax - vMin));

    let s = `<svg width="${W}" height="${H}" class="ga-svg" role="img" aria-label="요일별 시간대 평균 활성 사용자 히트맵">`;
    GA_DOW_ORDER.forEach((dow, r) => {
        const yy = m.t + r * cellH;
        s += `<text x="${m.l - 8}" y="${yy + cellH / 2}" text-anchor="end" dominant-baseline="middle" class="ga-tick${dow === 0 || dow === 6 ? ' ga-tick-strong' : ''}">${GA_DOW[dow]}</text>`;
        heat[dow].values.forEach((v, c) => {
            const xx = m.l + c * cw;
            s += `<rect x="${xx + 1}" y="${yy + 1}" width="${Math.max(1, cw - 2)}" height="${cellH - 2}" rx="3"
                class="ga-cell${v == null ? ' ga-cell-empty' : ''}" ${v == null ? '' : `style="fill:${color(v)}"`} data-dow="${dow}" data-c="${c}"/>`;
        });
    });
    const every = cw < 22 ? 3 : 1;
    hours.forEach((h, c) => {
        if (c % every !== 0) return;
        s += `<text x="${m.l + c * cw + cw / 2}" y="${H - 8}" text-anchor="middle" class="ga-tick">${h}</text>`;
    });
    s += '</svg>';
    el.innerHTML = s;

    document.getElementById('ga-heat-legend').innerHTML = `
        <span>${_gaFmt(vMin)}명</span>
        <span class="ga-heat-scale" style="background:linear-gradient(90deg, ${ramp.join(',')})"></span>
        <span>${_gaFmt(vMax)}명</span>`;

    el.querySelectorAll('.ga-cell').forEach(cell => {
        const dow = Number(cell.dataset.dow), c = Number(cell.dataset.c);
        cell.addEventListener('mousemove', ev => {
            const v = heat[dow].values[c];
            _gaShowTooltip(`<div class="ga-tt-title">${GA_DOW[dow]}요일 ${hours[c]}시</div>
                <div class="ga-tt-row"><span>평균 활성 사용자</span><b>${v == null ? '–' : _gaFmt(v) + '명'}</b></div>
                <div class="ga-tt-row"><span>평균 낸 날 수</span><b>${heat[dow].n}일</b></div>`, ev.clientX, ev.clientY);
        });
        cell.addEventListener('mouseleave', _gaHideTooltip);
    });
}

function _gaRampColor(stops, t) {
    t = Math.max(0, Math.min(1, t));
    const pos = t * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(pos));
    const f = pos - i;
    const a = _gaHex(stops[i]), b = _gaHex(stops[i + 1]);
    const mix = k => Math.round(a[k] + (b[k] - a[k]) * f);
    return `rgb(${mix(0)},${mix(1)},${mix(2)})`;
}
function _gaHex(h) { return [1, 3, 5].map(k => parseInt(h.slice(k, k + 2), 16)); }

// ---------------------------------------------------------------- 리사이즈·테마 변경 시 다시 그리기
(function () {
    let timer = null;
    const rerender = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { if (gaState.loaded) _gaRenderAll(); }, 120);
    };
    window.addEventListener('resize', rerender);
    new MutationObserver(rerender).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
