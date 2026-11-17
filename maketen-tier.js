/* =====================================================================
 * 텐텐팡팡 랭킹 분포 (랭킹 탭 카드) — 랭크 매치 / 싱글 두 모드
 *
 * 랭크 매치
 *   1) GET /api/v3/game/maketen/profiles/{profileId}  → tierRanges (티어별 포인트 구간)
 *   2) GET /api/v3/ranking/maketen/ranked/profiles/{profileId}?size=1000&page=N
 *      → 랭크 랭킹 전원(score = tierPoint)을 받아 tierRanges 구간으로 다시 분류해
 *        티어별 인원 / 포인트 히스토그램을 그린다.
 *      각 행에 서버가 내려준 tier 값도 있으므로, tierRanges 로 분류한 결과와 다르면 불일치로 알린다.
 *
 * 싱글
 *   GET /api/v3/ranking/maketen/single/profiles/{profileId}?size=1000&page=N
 *   → 이번 달 최고점수(score) / 그 판 콤보(combo) 전원. 상위 % 컷, 점수·콤보 분포를 그린다.
 *
 * 공용 함수(_rkHeaders, getRankingApiBase, RANKING_DEFAULT_PROFILE_ID, isLocalEnvironment)는 script.js 것을 쓴다.
 * ===================================================================== */

const MT_PAGE_SIZE = 1000;      // 랭킹 API 가 한 번에 내려주는 최대치 안쪽 (5000 까지 확인됨)
const MT_CONCURRENCY = 3;       // 동시에 보낼 페이지 요청 수
const MT_TIER_LABEL = { BRONZE: '브론즈', SILVER: '실버', GOLD: '골드', PLATINUM: '플래티넘', DIAMOND: '다이아몬드' };
const MT_ROUTE = { ranked: 'maketen/ranked', single: 'maketen/single' };
const MT_SINGLE_CUTS = [1, 5, 10, 25, 50]; // 싱글 상위 % 컷

const mtState = {
    mode: 'ranked',       // ranked | single
    country: 'ALL',
    scale: 'linear',      // 히스토그램 y축: linear | log
    results: { ranked: null, single: null },
    loading: false,
    loadSeq: 0,
};

function _mtEsc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const _mtN = n => Number(n).toLocaleString();
function _mtPct(p) {
    if (!Number.isFinite(p)) return '-';
    if (p > 0 && p < 0.1) return '<0.1';
    return p.toFixed(1);
}
const _mtColor = tier => `var(--mk-${tier}, var(--mk-text-2))`;
const _mtTierName = tier => MT_TIER_LABEL[tier] || tier;
function _mtRangeText(r) {
    return r.maxPoint === null || r.maxPoint === undefined ? `${_mtN(r.minPoint)}점 이상` : `${_mtN(r.minPoint)}–${_mtN(r.maxPoint)}점`;
}
// 오름차순 배열의 분위수 (q=0.9 → 하위 90% 지점)
function _mtQuantile(sorted, q) {
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] : null;
}
function _mtKpi(label, value, unit, sub) {
    return `
        <div class="mk-kpi">
            <div class="mk-kpi-label">${label}</div>
            <div class="mk-kpi-value">${value}<span class="mk-unit">${unit}</span></div>
            <div class="mk-kpi-sub">${sub}</div>
        </div>`;
}

function _mtProfileId() {
    const el = document.getElementById('rk-profile-id');
    return ((el && el.value) || '').trim() || RANKING_DEFAULT_PROFILE_ID;
}

async function _mtGet(url, profileId) {
    const res = await fetch(url, { headers: _rkHeaders(profileId) });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(json?.status?.code || json?.message || `HTTP ${res.status}`);
    if (json?.status?.code && json.status.code !== 'SUCCESS') throw new Error(json.status.code);
    return json;
}

function _mtRankingUrl(mode, profileId, page) {
    const params = new URLSearchParams({ countryCode: mtState.country, page: String(page), size: String(MT_PAGE_SIZE) });
    return `${getRankingApiBase()}/api/v3/ranking/${MT_ROUTE[mode]}/profiles/${encodeURIComponent(profileId)}?${params}`;
}

function _mtSetProgress(done, total, text) {
    const bar = document.getElementById('mk-progress');
    const fill = document.getElementById('mk-progress-fill');
    const status = document.getElementById('mk-status');
    if (bar) bar.classList.toggle('hidden', total === 0);
    if (fill) fill.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
    if (status) status.innerHTML = text || '';
}

// tierRanges 로 포인트 → 티어 (낮은 티어부터 오름차순, 최고 티어 maxPoint=null)
function _mtClassify(point, ranges) {
    for (let i = ranges.length - 1; i >= 0; i--) {
        if (point >= ranges[i].minPoint) return ranges[i].tier;
    }
    return ranges[0]?.tier ?? null;
}

/* ---------------- 조회 ---------------- */

function switchMakeTenMode(mode) {
    if (!MT_ROUTE[mode]) return;
    mtState.mode = mode;
    document.querySelectorAll('#mk-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    document.getElementById('mk-body').classList.toggle('hidden', mode !== 'ranked' || !mtState.results.ranked);
    document.getElementById('mk-single-body').classList.toggle('hidden', mode !== 'single' || !mtState.results.single);
    if (mtState.results[mode]) renderMakeTenStats();
    else loadMakeTenStats();
}

// 하위 호환 (예전 버튼 / 콘솔에서 부르던 이름)
function loadMakeTenTiers() { return loadMakeTenStats(); }

async function loadMakeTenStats() {
    const card = document.getElementById('mk-tier-card');
    if (!card) return;
    const mode = mtState.mode;
    const seq = ++mtState.loadSeq;
    mtState.loading = true;

    const profileId = _mtProfileId();
    const btn = document.getElementById('mk-reload-btn');
    if (btn) btn.disabled = true;
    document.getElementById('mk-error').classList.add('hidden');
    _mtSetProgress(0, 1, `<i class="fas fa-spinner fa-spin mr-1"></i>${mode === 'ranked' ? '티어 구간과 ' : '프로필과 '}첫 페이지 조회 중...`);

    try {
        const profileUrl = `${getRankingApiBase()}/api/v3/game/maketen/profiles/${encodeURIComponent(profileId)}`;
        const [profileJson, firstJson] = await Promise.all([
            _mtGet(profileUrl, profileId),
            _mtGet(_mtRankingUrl(mode, profileId, 1), profileId),
        ]);
        if (seq !== mtState.loadSeq) return;

        const profile = profileJson?.data ?? {};
        const first = firstJson?.data ?? {};
        const pages = Math.max(1, Number(first.totalPages) || 1);
        const rows = [...(first.rankings ?? [])];
        let done = 1;
        const progress = () => _mtSetProgress(done, pages, `<i class="fas fa-spinner fa-spin mr-1"></i>랭킹 받는 중... ${done}/${pages} 페이지`);
        progress();

        // 나머지 페이지는 동시에 MT_CONCURRENCY 개씩
        const pending = [];
        for (let p = 2; p <= pages; p++) pending.push(p);
        const byPage = new Map();
        const worker = async () => {
            while (pending.length) {
                const p = pending.shift();
                const json = await _mtGet(_mtRankingUrl(mode, profileId, p), profileId);
                if (seq !== mtState.loadSeq) return;
                byPage.set(p, json?.data?.rankings ?? []);
                done++;
                progress();
            }
        };
        await Promise.all(Array.from({ length: Math.min(MT_CONCURRENCY, pending.length) }, worker));
        if (seq !== mtState.loadSeq) return;
        for (let p = 2; p <= pages; p++) rows.push(...(byPage.get(p) ?? []));

        _mtFillCountries(first.countryCodes);

        const base = { profileId, country: mtState.country, fetchedAt: new Date(), pages };
        if (mode === 'ranked') {
            const ranges = (profile.tierRanges ?? []).slice().sort((a, b) => a.minPoint - b.minPoint);
            if (ranges.length === 0) throw new Error('프로필 응답에 tierRanges 가 없습니다.');
            mtState.results.ranked = { ...base, ..._mtAggregateRanked(rows, ranges, profile) };
        } else {
            mtState.results.single = { ...base, ..._mtAggregateSingle(rows, profile, first) };
        }
        _mtSetProgress(0, 0, '');
        if (mtState.mode === mode) renderMakeTenStats();
    } catch (e) {
        if (seq !== mtState.loadSeq) return;
        _mtSetProgress(0, 0, '');
        const errEl = document.getElementById('mk-error');
        const localHint = (typeof isLocalEnvironment === 'function' && isLocalEnvironment() && /Failed to fetch|NetworkError/i.test(e.message))
            ? '<p class="text-xs mt-2">로컬(localhost/file) 환경에서는 API의 CORS 정책상 호출할 수 없습니다. 배포된 QA 페이지에서 확인해 주세요.</p>'
            : '';
        errEl.innerHTML = `<i class="fas fa-exclamation-circle mr-2"></i>${mode === 'ranked' ? '랭크' : '싱글'} 분포 조회 실패: ${_mtEsc(e.message)}${localHint}`;
        errEl.classList.remove('hidden');
    } finally {
        if (seq === mtState.loadSeq) {
            mtState.loading = false;
            if (btn) btn.disabled = false;
        }
    }
}

function _mtAggregateRanked(rows, ranges, profile) {
    const points = [];
    const tiers = ranges.map(r => ({ ...r, count: 0, lo: Infinity, hi: -Infinity }));
    const idx = Object.fromEntries(tiers.map((t, i) => [t.tier, i]));
    const mismatches = [];

    rows.forEach(row => {
        const pt = Number(row.score);
        if (!Number.isFinite(pt)) return;
        points.push(pt);
        const tier = _mtClassify(pt, ranges);
        const t = tiers[idx[tier]];
        t.count++;
        if (pt < t.lo) t.lo = pt;
        if (pt > t.hi) t.hi = pt;
        if (row.tier && String(row.tier).toUpperCase() !== tier) {
            mismatches.push({ rank: row.rank, point: pt, server: row.tier, expected: tier });
        }
    });
    points.sort((a, b) => a - b);
    const n = points.length;

    return {
        ranges, tiers, points, n, mismatches,
        median: _mtQuantile(points, 0.5),
        mean: n ? points.reduce((a, b) => a + b, 0) / n : null,
        max: n ? points[n - 1] : null,
        min: n ? points[0] : null,
        p99: _mtQuantile(points, 0.99),
        me: profile.battle ? { point: Number(profile.battle.tierPoint), tier: profile.battle.tier, rank: profile.battle.rank } : null,
    };
}

function _mtAggregateSingle(rows, profile) {
    const scores = [];
    const combos = [];
    const pairs = [];
    const zeroRanks = [];
    const scoreCount = new Map();

    rows.forEach(row => {
        const sc = Number(row.score);
        if (!Number.isFinite(sc)) return;
        scores.push(sc);
        scoreCount.set(sc, (scoreCount.get(sc) || 0) + 1);
        if (sc === 0) zeroRanks.push(row.rank);
        const cb = Number(row.combo);
        if (row.combo !== null && row.combo !== undefined && Number.isFinite(cb)) {
            combos.push(cb);
            pairs.push([sc, cb]);
        }
    });
    scores.sort((a, b) => a - b);
    combos.sort((a, b) => a - b);
    const n = scores.length;

    // 점수 ↔ 콤보 피어슨 상관계수
    let corr = null;
    if (pairs.length > 2) {
        const mx = pairs.reduce((a, p) => a + p[0], 0) / pairs.length;
        const my = pairs.reduce((a, p) => a + p[1], 0) / pairs.length;
        let sxy = 0, sxx = 0, syy = 0;
        pairs.forEach(([x, yv]) => { sxy += (x - mx) * (yv - my); sxx += (x - mx) ** 2; syy += (yv - my) ** 2; });
        corr = sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
    }

    // 상위 N% 컷: 상위 N% 에 드는 마지막 사람의 점수 (순위 = ceil(n*N/100))
    const desc = scores.slice().reverse();
    const cuts = MT_SINGLE_CUTS.map(p => {
        const rank = Math.max(1, Math.ceil(n * p / 100));
        const score = desc[rank - 1];
        return { p, rank, score, atOrAbove: n - _mtLowerBound(scores, score) };
    });

    // 동점인데 순위가 갈린 점수 (공동 순위가 아님)
    let tiedScores = 0, tiedPeople = 0;
    scoreCount.forEach(c => { if (c > 1) { tiedScores++; tiedPeople += c; } });

    const single = profile.single || null;
    return {
        points: scores, combos, n, cuts, corr,
        median: _mtQuantile(scores, 0.5),
        mean: n ? scores.reduce((a, b) => a + b, 0) / n : null,
        max: n ? scores[n - 1] : null,
        min: n ? scores[0] : null,
        p99: _mtQuantile(scores, 0.99),
        comboMedian: _mtQuantile(combos, 0.5),
        comboP90: _mtQuantile(combos, 0.9),
        comboMax: combos.length ? combos[combos.length - 1] : null,
        zeroCount: zeroRanks.length,
        zeroFrom: zeroRanks.length ? Math.min(...zeroRanks) : null,
        zeroTo: zeroRanks.length ? Math.max(...zeroRanks) : null,
        tiedScores, tiedPeople,
        me: single && Number(single.bestScore) > 0 ? { point: Number(single.bestScore), combo: single.bestCombo, rank: single.rank } : null,
    };
}

// 오름차순 배열에서 v 이상이 처음 나오는 위치
function _mtLowerBound(sorted, v) {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < v) lo = mid + 1; else hi = mid; }
    return lo;
}

function _mtFillCountries(codes) {
    const sel = document.getElementById('mk-country');
    if (!sel || !Array.isArray(codes) || codes.length === 0) return;
    const PINNED = ['KR', 'JP', 'US'];
    const rest = codes.filter(c => c && c !== 'ALL' && !PINNED.includes(c)).sort();
    const options = ['ALL', ...PINNED.filter(c => codes.includes(c)), ...rest];
    if (!options.includes(mtState.country)) options.push(mtState.country);
    const flag = c => (typeof _rkFlag === 'function' ? _rkFlag(c) + ' ' : '');
    sel.innerHTML = options.map(c =>
        `<option value="${_mtEsc(c)}"${c === mtState.country ? ' selected' : ''}>${c === 'ALL' ? '전체 국가' : flag(c) + _mtEsc(c)}</option>`
    ).join('');
}

function changeMakeTenTierCountry(code) {
    mtState.country = code || 'ALL';
    mtState.results = { ranked: null, single: null }; // 다른 모드 결과도 국가가 달라졌으니 버린다
    loadMakeTenStats();
}

function setMakeTenTierScale(scale) {
    mtState.scale = scale;
    document.querySelectorAll('.mk-scale button').forEach(b => b.classList.toggle('active', b.dataset.scale === scale));
    _mtDrawCharts();
}

/* ---------------- 렌더 ---------------- */

function renderMakeTenStats() {
    const mode = mtState.mode;
    const r = mtState.results[mode];
    if (!r) return;
    document.getElementById('mk-body').classList.toggle('hidden', mode !== 'ranked');
    document.getElementById('mk-single-body').classList.toggle('hidden', mode !== 'single');

    const pad2 = x => String(x).padStart(2, '0');
    const t = r.fetchedAt;
    document.getElementById('mk-meta').textContent =
        `PROD · ${mode === 'ranked' ? '랭크 매치' : '싱글'} · ${r.country === 'ALL' ? '전체 국가' : r.country} · ` +
        `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${pad2(t.getHours())}:${pad2(t.getMinutes())} 기준 · ${r.pages + 1}회 조회`;

    if (mode === 'ranked') _mtRenderRanked(r);
    else _mtRenderSingle(r);
}
// 하위 호환
function renderMakeTenTiers() { renderMakeTenStats(); }

function _mtDrawCharts() {
    const r = mtState.results[mtState.mode];
    if (!r) return;
    if (mtState.mode === 'ranked') _mtRankedHistogram(r);
    else { _mtSingleHistogram(r); _mtComboHistogram(r); }
}

/* ----- 랭크 매치 ----- */

function _mtRenderRanked(r) {
    const goldIdx = r.tiers.findIndex(x => x.tier === 'GOLD');
    const goldUp = goldIdx >= 0 ? r.tiers.slice(goldIdx).reduce((a, x) => a + x.count, 0) : null;
    const top = r.tiers[r.tiers.length - 1];
    document.getElementById('mk-kpis').innerHTML =
        _mtKpi('랭크 참여자', _mtN(r.n), '명', '랭크 매치 기록 보유') +
        _mtKpi('중앙값 포인트', r.median === null ? '-' : _mtN(r.median), '점', `평균 ${r.mean === null ? '-' : _mtN(Math.round(r.mean))}점 · 최고 ${r.max === null ? '-' : _mtN(r.max)}점`) +
        _mtKpi('골드 이상', goldUp === null ? '-' : _mtPct(r.n ? goldUp / r.n * 100 : 0), '%', `${goldUp === null ? '-' : _mtN(goldUp)}명`) +
        _mtKpi(`${_mtTierName(top.tier)}`, _mtPct(r.n ? top.count / r.n * 100 : 0), '%', `${_mtN(top.count)}명 · ${_mtRangeText(top)}`);

    // 100% 비율 띠 (낮은 티어부터 왼쪽)
    document.getElementById('mk-strip').innerHTML = r.tiers.map(x =>
        x.count ? `<span style="flex:${x.count} 1 0;background:${_mtColor(x.tier)}" title="${_mtTierName(x.tier)} ${_mtPct(x.count / r.n * 100)}%"></span>` : ''
    ).join('');

    _mtTierRows(r);
    _mtRankedHistogram(r);
    _mtTable(r);
    _mtMismatch(r);
}

// 티어별 가로 막대 — 높은 티어가 위
function _mtTierRows(r) {
    const el = document.getElementById('mk-tier-rows');
    const maxCount = Math.max(1, ...r.tiers.map(x => x.count));
    let cumAbove = 0; // 위 티어 누적 (상위 % 계산)
    const rows = [];
    for (let i = r.tiers.length - 1; i >= 0; i--) {
        const x = r.tiers[i];
        cumAbove += x.count;
        const pct = r.n ? x.count / r.n * 100 : 0;
        const isMe = r.me && r.me.point >= x.minPoint && (x.maxPoint === null || r.me.point <= x.maxPoint);
        rows.push(`
            <div class="mk-tier-row" data-i="${i}" data-cum="${cumAbove}">
                <div>
                    <div class="mk-tier-name"><span class="mk-tier-key" style="background:${_mtColor(x.tier)}"></span>${_mtTierName(x.tier)}${isMe ? ' <i class="fas fa-user text-[10px]" style="color:var(--mk-text-2)" title="조회 프로필의 티어"></i>' : ''}</div>
                    <div class="mk-tier-range">${_mtRangeText(x)}</div>
                </div>
                <div class="mk-tier-track">
                    <span class="mk-tier-fill" style="width:${(x.count / maxCount * 100).toFixed(2)}%;background:${_mtColor(x.tier)}"></span>
                </div>
                <div class="mk-tier-val"><span class="mk-tier-count">${_mtN(x.count)}명</span><span class="mk-tier-pct">${_mtPct(pct)}%</span></div>
            </div>`);
    }
    el.innerHTML = rows.join('');

    el.querySelectorAll('.mk-tier-row').forEach(row => {
        const x = r.tiers[Number(row.dataset.i)];
        const cum = Number(row.dataset.cum);
        row.addEventListener('mousemove', ev => _mtShowTooltip(`
            <div class="mk-tt-title"><span class="mk-tier-key" style="background:${_mtColor(x.tier)}"></span>${_mtTierName(x.tier)} <span style="font-weight:600;opacity:.7">${x.tier}</span></div>
            <div class="mk-tt-row"><span>구간</span><b>${_mtRangeText(x)}</b></div>
            <div class="mk-tt-row"><span>인원</span><b>${_mtN(x.count)}명 (${_mtPct(r.n ? x.count / r.n * 100 : 0)}%)</b></div>
            <div class="mk-tt-row"><span>이 티어 이상</span><b>상위 ${_mtPct(r.n ? cum / r.n * 100 : 0)}%</b></div>
            ${x.count ? `<div class="mk-tt-row"><span>실제 포인트</span><b>${_mtN(x.lo)}–${_mtN(x.hi)}점</b></div>` : ''}`, ev.clientX, ev.clientY));
        row.addEventListener('mouseleave', _mtHideTooltip);
    });
}

function _mtRankedHistogram(r) {
    const topMin = r.ranges[r.ranges.length - 1].minPoint;
    const out = _mtHist(document.getElementById('mk-hist'), {
        points: r.points, min: r.min, max: r.max,
        capHint: Math.max(topMin + 500, Math.ceil(r.p99 / 100) * 100),
        widths: [10, 20, 25, 50, 100, 200, 500],
        xSteps: [50, 100, 200, 250, 500, 1000],
        unit: '점',
        colorOf: start => _mtColor(_mtClassify(start, r.ranges)),
        boundaries: r.ranges.slice(1).map(rg => ({ v: rg.minPoint, label: _mtTierName(rg.tier), sub: `${_mtN(rg.minPoint)}+` })),
        me: r.me ? { v: r.me.point, label: `${_mtN(r.me.point)}점` } : null,
        ariaLabel: '텐텐팡팡 랭크 포인트 분포 히스토그램',
        tooltip: (b, rangeText) => {
            const tier = _mtClassify(b.start, r.ranges);
            return `<div class="mk-tt-title"><span class="mk-tier-key" style="background:${_mtColor(tier)}"></span>${rangeText}</div>
                <div class="mk-tt-row"><span>티어</span><b>${_mtTierName(tier)}${b.over ? ' 이상' : ''}</b></div>
                <div class="mk-tt-row"><span>인원</span><b>${_mtN(b.count)}명 (${_mtPct(b.count / r.n * 100)}%)</b></div>`;
        },
    });
    if (out) {
        document.getElementById('mk-hist-desc').textContent =
            `${out.w}점 단위 · ${out.hasOver ? `${_mtN(out.cap)}점 이상은 맨 오른쪽 '+' 칸에 모음 · ` : ''}세로 실선은 조회 프로필(${r.profileId}) 위치`;
    }
}

function _mtTable(r) {
    let cum = 0;
    const rows = [];
    for (let i = r.tiers.length - 1; i >= 0; i--) {
        const x = r.tiers[i];
        cum += x.count;
        rows.push(`<tr>
            <td><span class="inline-flex items-center gap-2"><span class="mk-tier-key" style="background:${_mtColor(x.tier)}"></span>${_mtTierName(x.tier)} <span style="color:var(--mk-text-2)">${x.tier}</span></span></td>
            <td>${_mtRangeText(x)}</td>
            <td class="r">${_mtN(x.count)}</td>
            <td class="r">${_mtPct(r.n ? x.count / r.n * 100 : 0)}%</td>
            <td class="r">${_mtPct(r.n ? cum / r.n * 100 : 0)}%</td>
            <td class="r">${x.count ? `${_mtN(x.lo)} – ${_mtN(x.hi)}` : '-'}</td>
        </tr>`);
    }
    document.getElementById('mk-table-body').innerHTML = rows.join('') +
        `<tr><td style="font-weight:800">합계</td><td></td><td class="r" style="font-weight:800">${_mtN(r.n)}</td><td class="r">100%</td><td></td><td class="r">${_mtN(r.min)} – ${_mtN(r.max)}</td></tr>`;
}

// 서버가 준 tier 와 tierRanges 로 분류한 티어가 다른 행
function _mtMismatch(r) {
    const el = document.getElementById('mk-mismatch');
    if (!r.mismatches.length) {
        el.innerHTML = `<i class="fas fa-circle-check mr-1.5"></i>랭킹 응답의 <code>tier</code> 값이 tierRanges 구간과 전부 일치합니다 (${_mtN(r.n)}명).`;
        el.className = 'text-xs mt-3 text-emerald-600';
        return;
    }
    const sample = r.mismatches.slice(0, 5).map(x =>
        `${_mtN(x.rank)}위 ${_mtN(x.point)}점: 서버 ${_mtEsc(x.server)} / 구간상 ${_mtEsc(x.expected)}`).join(' · ');
    el.innerHTML = `<i class="fas fa-triangle-exclamation mr-1.5"></i>랭킹 응답의 <code>tier</code> 값이 tierRanges 구간과 다른 행이 <b>${_mtN(r.mismatches.length)}건</b> 있습니다. ${sample}${r.mismatches.length > 5 ? ' …' : ''}`;
    el.className = 'text-xs mt-3 text-amber-600';
}

/* ----- 싱글 ----- */

function _mtRenderSingle(r) {
    const top10 = r.cuts.find(c => c.p === 10);
    const top1 = r.cuts.find(c => c.p === 1);
    document.getElementById('mk-single-kpis').innerHTML =
        _mtKpi('싱글 참여자', _mtN(r.n), '명', '이번 달 기록 보유') +
        _mtKpi('중앙값 최고점수', r.median === null ? '-' : _mtN(r.median), '점', `평균 ${r.mean === null ? '-' : _mtN(Math.round(r.mean))}점 · 최고 ${r.max === null ? '-' : _mtN(r.max)}점`) +
        _mtKpi('상위 10% 컷', top10 ? _mtN(top10.score) : '-', '점', top1 ? `상위 1% 컷 ${_mtN(top1.score)}점` : '') +
        _mtKpi('중앙값 콤보', r.comboMedian === null ? '-' : _mtN(r.comboMedian), '콤보', `상위 10% ${r.comboP90 === null ? '-' : _mtN(r.comboP90)}콤보 · 최고 ${r.comboMax === null ? '-' : _mtN(r.comboMax)}`);

    _mtCutRows(r);
    _mtSingleHistogram(r);
    _mtComboHistogram(r);
    _mtSingleTable(r);
    _mtSingleChecks(r);
}

// 상위 N% 컷 — 막대 길이 = 컷 점수 (최고점 대비)
function _mtCutRows(r) {
    const el = document.getElementById('mk-cut-rows');
    const max = Math.max(1, r.max || 0);
    const rows = r.cuts.map((c, i) => `
        <div class="mk-tier-row" data-i="${i}">
            <div>
                <div class="mk-tier-name">상위 ${c.p}%</div>
                <div class="mk-tier-range">${_mtN(c.rank)}위까지</div>
            </div>
            <div class="mk-tier-track">
                <span class="mk-tier-fill" style="width:${(c.score / max * 100).toFixed(2)}%;background:var(--mk-single)"></span>
            </div>
            <div class="mk-tier-val"><span class="mk-tier-count">${_mtN(c.score)}점</span><span class="mk-tier-pct">이상</span></div>
        </div>`);
    // 조회 프로필이 어디쯤인지 한 줄 덧붙임
    if (r.me) {
        const above = r.n - _mtLowerBound(r.points, r.me.point + 1); // 나보다 높은 사람
        rows.push(`<p class="mk-sub-desc" style="margin-top:2px"><i class="fas fa-user mr-1"></i>조회 프로필 ${_mtEsc(r.profileId)}: ${_mtN(r.me.point)}점 · 상위 ${_mtPct(r.n ? (above + 1) / r.n * 100 : 0)}%${r.me.rank ? ` (${_mtN(r.me.rank)}위)` : ''}</p>`);
    }
    el.innerHTML = rows.join('');

    el.querySelectorAll('.mk-tier-row').forEach(row => {
        const c = r.cuts[Number(row.dataset.i)];
        row.addEventListener('mousemove', ev => _mtShowTooltip(`
            <div class="mk-tt-title">상위 ${c.p}% 컷</div>
            <div class="mk-tt-row"><span>컷 순위</span><b>${_mtN(c.rank)}위 / ${_mtN(r.n)}명</b></div>
            <div class="mk-tt-row"><span>컷 점수</span><b>${_mtN(c.score)}점</b></div>
            <div class="mk-tt-row"><span>이 점수 이상</span><b>${_mtN(c.atOrAbove)}명 (동점 포함)</b></div>`, ev.clientX, ev.clientY));
        row.addEventListener('mouseleave', _mtHideTooltip);
    });
}

function _mtSingleHistogram(r) {
    const top10 = r.cuts.find(c => c.p === 10);
    const top1 = r.cuts.find(c => c.p === 1);
    const marks = [];
    if (top10) marks.push({ v: top10.score, label: '상위 10%', sub: `${_mtN(top10.score)}+` });
    if (top1) marks.push({ v: top1.score, label: '상위 1%', sub: `${_mtN(top1.score)}+` });
    const out = _mtHist(document.getElementById('mk-single-hist'), {
        points: r.points, min: r.min, max: r.max,
        capHint: Math.max(Math.ceil(r.p99 / 100) * 100 + 200, 500),
        widths: [10, 20, 25, 50, 100, 200, 500],
        xSteps: [100, 200, 250, 500, 1000],
        unit: '점',
        colorOf: () => 'var(--mk-single)',
        boundaries: marks,
        me: r.me ? { v: r.me.point } : null,
        ariaLabel: '텐텐팡팡 싱글 이번 달 최고점수 분포 히스토그램',
        tooltip: (b, rangeText) => {
            const above = r.n - _mtLowerBound(r.points, b.start); // 이 칸 시작점 이상
            return `<div class="mk-tt-title"><span class="mk-tier-key" style="background:var(--mk-single)"></span>${rangeText}</div>
                <div class="mk-tt-row"><span>인원</span><b>${_mtN(b.count)}명 (${_mtPct(b.count / r.n * 100)}%)</b></div>
                <div class="mk-tt-row"><span>${_mtN(b.start)}점 이상</span><b>상위 ${_mtPct(above / r.n * 100)}%</b></div>`;
        },
    });
    if (out) {
        document.getElementById('mk-single-hist-desc').textContent =
            `${out.w}점 단위 · ${out.hasOver ? `${_mtN(out.cap)}점 이상은 맨 오른쪽 '+' 칸에 모음 · ` : ''}점선은 상위 % 컷, 세로 실선은 조회 프로필(${r.profileId}) 위치`;
    }
}

function _mtComboHistogram(r) {
    if (!r.combos.length) { document.getElementById('mk-combo-hist').innerHTML = ''; return; }
    const cMin = r.combos[0], cMax = r.combos[r.combos.length - 1];
    const p99 = _mtQuantile(r.combos, 0.99);
    const out = _mtHist(document.getElementById('mk-combo-hist'), {
        points: r.combos, min: cMin, max: cMax,
        capHint: Math.max(10, p99 + 5),
        widths: [1, 2, 5, 10],
        xSteps: [5, 10, 20, 50],
        unit: '콤보',
        height: 200,
        colorOf: () => 'var(--mk-single)',
        boundaries: [],
        me: r.me && Number.isFinite(Number(r.me.combo)) ? { v: Number(r.me.combo) } : null,
        ariaLabel: '텐텐팡팡 싱글 최고점수 판의 콤보 분포 히스토그램',
        tooltip: (b, rangeText) => `<div class="mk-tt-title"><span class="mk-tier-key" style="background:var(--mk-single)"></span>${rangeText}</div>
            <div class="mk-tt-row"><span>인원</span><b>${_mtN(b.count)}명 (${_mtPct(b.count / r.combos.length * 100)}%)</b></div>`,
    });
    if (out) {
        document.getElementById('mk-combo-desc').textContent =
            `${out.w === 1 ? '1콤보' : `${out.w}콤보`} 단위${out.hasOver ? ` · ${_mtN(out.cap)}콤보 이상은 '+' 칸` : ''}` +
            (r.corr !== null ? ` · 점수와의 상관계수 ${r.corr.toFixed(2)}` : '');
    }
}

function _mtSingleTable(r) {
    document.getElementById('mk-single-table-body').innerHTML = r.cuts.map(c => `<tr>
        <td>상위 ${c.p}%</td>
        <td class="r">${_mtN(c.rank)}위</td>
        <td class="r">${_mtN(c.score)}점</td>
        <td class="r">${_mtN(c.atOrAbove)}명</td>
    </tr>`).join('') +
        `<tr><td style="font-weight:800">전체</td><td class="r">${_mtN(r.n)}명</td><td class="r">${_mtN(r.min)} – ${_mtN(r.max)}점</td><td class="r">중앙값 ${_mtN(r.median)}점</td></tr>`;
}

// 싱글 QA 확인 항목: 0점 기록, 동점 순위
function _mtSingleChecks(r) {
    const el = document.getElementById('mk-single-checks');
    const items = [];
    if (r.zeroCount) {
        items.push(`<p class="text-amber-600"><i class="fas fa-triangle-exclamation mr-1.5"></i>최고점수 <b>0점</b>인 기록이 <b>${_mtN(r.zeroCount)}명</b> 랭킹에 올라 있습니다 (${_mtN(r.zeroFrom)}–${_mtN(r.zeroTo)}위). 0점 판도 랭킹에 등록되는 게 의도인지 확인이 필요합니다.</p>`);
    } else {
        items.push(`<p class="text-emerald-600"><i class="fas fa-circle-check mr-1.5"></i>0점 기록이 랭킹에 없습니다.</p>`);
    }
    if (r.tiedScores) {
        items.push(`<p style="color:var(--mk-text-2)"><i class="fas fa-circle-info mr-1.5"></i>같은 점수인데 순위가 다르게 매겨진 경우: 점수 ${_mtN(r.tiedScores)}개, ${_mtN(r.tiedPeople)}명. 동점자는 공동 순위가 아니라 서버의 다른 기준(예: 먼저 달성한 사람)으로 갈립니다.</p>`);
    }
    el.innerHTML = items.join('');
}

/* ---------------- 공용 히스토그램 ---------------- */

/**
 * 정수 값 배열의 히스토그램. 칸(bin) 폭은 widths 중 칸 수가 화면에 맞는 가장 작은 값.
 * capHint 이상 값은 맨 오른쪽 '+' 칸에 모은다.
 * opt: { points(오름차순), min, max, capHint, widths, xSteps, unit, height?, colorOf(start),
 *        boundaries:[{v,label,sub}], me:{v}?, ariaLabel, tooltip(bin, rangeText) }
 * 반환: { w, cap, hasOver } (그리지 못하면 null)
 */
function _mtHist(el, opt) {
    if (!el) return null;
    const W = el.clientWidth;
    if (!W || !opt.points.length) { el.innerHTML = ''; return null; }
    const H = opt.height || 260;
    const hasMarks = opt.boundaries.length > 0;
    const m = { l: 44, r: 12, t: hasMarks ? 30 : 18, b: 28 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;

    let cap = opt.capHint;
    const maxBins = Math.max(20, Math.min(100, Math.floor(iw / 7)));
    const w = opt.widths.find(c => (cap - Math.floor(opt.min / c) * c) / c <= maxBins) || opt.widths[opt.widths.length - 1];
    const lo = Math.floor(opt.min / w) * w;
    cap = Math.max(lo + w, Math.ceil(cap / w) * w);
    if (opt.max < cap) cap = Math.ceil((opt.max + 1) / w) * w;
    const nBins = Math.round((cap - lo) / w);
    const hasOver = opt.max >= cap;

    const bins = Array.from({ length: nBins + (hasOver ? 1 : 0) }, (_, i) => {
        const start = lo + i * w;
        const over = hasOver && i === nBins;
        return { start, end: over ? opt.max : start + w - 1, over, count: 0 };
    });
    opt.points.forEach(p => {
        let i = Math.floor((p - lo) / w);
        if (i >= nBins) i = hasOver ? nBins : nBins - 1;
        bins[Math.max(0, i)].count++;
    });

    const nb = bins.length;
    const overGap = hasOver ? 8 : 0;
    const band = (iw - overGap) / nb;
    const xAt = i => m.l + band * i + (hasOver && i === nBins ? overGap : 0);
    const xPoint = p => m.l + ((p - lo) / (cap - lo)) * (band * nBins);
    const gap = band >= 5 ? 2 : band >= 3 ? 1 : 0;
    const bw = Math.max(1, band - gap);
    const base = m.t + ih;

    const maxCount = Math.max(1, ...bins.map(b => b.count));
    const log = mtState.scale === 'log';
    let yMax, ticks;
    if (log) {
        yMax = Math.log10(maxCount + 1);
        // log10(v+1) 이라 1 은 바닥(0)에 너무 붙는다 — 0, 10, 100, 1000 … 만 표시
        ticks = [0];
        for (let v = 10; Math.log10(v + 1) <= yMax; v *= 10) ticks.push(v);
    } else {
        const raw = maxCount / 4;
        const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1))));
        const mm = raw / p;
        const step = Math.max(1, (mm <= 1 ? 1 : mm <= 2 ? 2 : mm <= 2.5 ? 2.5 : mm <= 5 ? 5 : 10) * p);
        yMax = Math.ceil(maxCount / step) * step;
        ticks = [];
        for (let v = 0; v <= yMax + 1e-9; v += step) ticks.push(v);
    }
    const yv = v => log ? Math.log10(v + 1) : v;
    const y = v => m.t + ih - (yv(v) / yMax) * ih;

    let s = `<svg width="${W}" height="${H}" class="mk-svg" role="img" aria-label="${_mtEsc(opt.ariaLabel)} (${w}${opt.unit} 단위)">`;
    ticks.forEach(v => {
        s += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="mk-grid"/>`;
        s += `<text x="${m.l - 8}" y="${y(v)}" text-anchor="end" dominant-baseline="middle" class="mk-tick">${_mtN(v)}</text>`;
    });

    bins.forEach((b, i) => {
        if (!b.count) return;
        const x0 = xAt(i) + gap / 2, x1 = x0 + bw, y0 = y(b.count);
        const rr = Math.min(3, bw / 2, base - y0);
        s += `<path d="M${x0} ${base}V${y0 + rr}Q${x0} ${y0} ${x0 + rr} ${y0}H${x1 - rr}Q${x1} ${y0} ${x1} ${y0 + rr}V${base}Z" class="mk-bar" data-i="${i}" style="fill:${opt.colorOf(b.start, b.over)}"/>`;
    });
    s += `<line x1="${m.l}" x2="${W - m.r}" y1="${base}" y2="${base}" class="mk-axis"/>`;

    // 경계선 (티어 시작 / 상위 % 컷) — 점선 + 위쪽 라벨
    opt.boundaries.forEach(bd => {
        if (bd.v <= lo || bd.v >= cap) return;
        const x = xPoint(bd.v);
        const anchorEnd = x > W - m.r - 60; // 오른쪽 끝이면 라벨을 왼쪽으로
        const tx = anchorEnd ? x - 4 : x + 4;
        const anchor = anchorEnd ? 'end' : 'start';
        s += `<line x1="${x}" x2="${x}" y1="${m.t - 6}" y2="${base}" class="mk-boundary"/>`;
        s += `<text x="${tx}" y="${m.t - 16}" text-anchor="${anchor}" class="mk-boundary-label">${_mtEsc(bd.label)}</text>`;
        if (bd.sub) s += `<text x="${tx}" y="${m.t - 4}" text-anchor="${anchor}" class="mk-boundary-sub">${_mtEsc(bd.sub)}</text>`;
    });

    // 최빈 구간 하나만 값 라벨
    let peak = 0;
    bins.forEach((b, i) => { if (b.count > bins[peak].count) peak = i; });
    const peakX = xAt(peak) + band / 2;
    s += `<text x="${Math.min(W - m.r - 30, Math.max(m.l + 30, peakX))}" y="${y(bins[peak].count) - 6}" text-anchor="middle" class="mk-value-label">${_mtN(bins[peak].count)}명</text>`;

    // 조회 프로필 위치
    if (opt.me && Number.isFinite(opt.me.v) && opt.me.v >= lo) {
        const mx = opt.me.v >= cap ? xAt(nBins) + band / 2 : xPoint(opt.me.v + 0.5);
        s += `<line x1="${mx}" x2="${mx}" y1="${m.t + 4}" y2="${base}" class="mk-me-line"/>`;
        s += `<circle cx="${mx}" cy="${m.t + 4}" r="4" style="fill:var(--mk-me);stroke:var(--mk-surface);stroke-width:2"/>`;
    }

    // x축 눈금: 축 폭에 맞는 간격
    const span = cap - lo;
    const xStep = opt.xSteps.find(st => span / st <= Math.max(3, Math.floor(iw / 70))) || opt.xSteps[opt.xSteps.length - 1];
    for (let v = Math.ceil(lo / xStep) * xStep; v <= cap; v += xStep) {
        s += `<text x="${xPoint(v)}" y="${base + 16}" text-anchor="middle" class="mk-tick">${_mtN(v)}</text>`;
    }
    if (hasOver) s += `<text x="${xAt(nBins) + band / 2}" y="${base + 16}" text-anchor="middle" class="mk-tick">+</text>`;

    // 히트 영역 (막대보다 넓게, 칸 전체 높이)
    bins.forEach((b, i) => {
        s += `<rect x="${xAt(i)}" y="${m.t}" width="${band}" height="${ih}" fill="transparent" class="mk-hit" data-i="${i}"/>`;
    });
    s += '</svg>';
    el.innerHTML = s;

    const svg = el.querySelector('svg');
    const bars = svg.querySelectorAll('.mk-bar');
    svg.querySelectorAll('.mk-hit').forEach(h => {
        const i = Number(h.dataset.i);
        const b = bins[i];
        h.addEventListener('mousemove', ev => {
            bars.forEach(bar => bar.classList.toggle('mk-dim', Number(bar.dataset.i) !== i));
            const rangeText = b.over ? `${_mtN(b.start)}${opt.unit} 이상` : (w === 1 ? `${_mtN(b.start)}${opt.unit}` : `${_mtN(b.start)}–${_mtN(b.end)}${opt.unit}`);
            const meHere = opt.me && opt.me.v >= b.start && (b.over || opt.me.v <= b.end);
            _mtShowTooltip(opt.tooltip(b, rangeText) +
                (meHere ? `<div class="mk-tt-row"><span>조회 프로필</span><b>${_mtN(opt.me.v)}${opt.unit}</b></div>` : ''), ev.clientX, ev.clientY);
        });
        h.addEventListener('mouseleave', () => { bars.forEach(bar => bar.classList.remove('mk-dim')); _mtHideTooltip(); });
    });
    return { w, cap, hasOver };
}

/* ---------------- 툴팁 ---------------- */

function _mtShowTooltip(html, clientX, clientY) {
    let tt = document.getElementById('mk-tooltip');
    if (!tt) {
        tt = document.createElement('div');
        tt.id = 'mk-tooltip';
        tt.className = 'mk-tooltip';
        tt.setAttribute('role', 'tooltip');
        document.body.appendChild(tt);
    }
    tt.innerHTML = html;
    tt.style.display = 'block';
    const rect = tt.getBoundingClientRect();
    let x = clientX + 14, yy = clientY + 14;
    if (x + rect.width > window.innerWidth - 8) x = clientX - rect.width - 14;
    if (yy + rect.height > window.innerHeight - 8) yy = clientY - rect.height - 14;
    tt.style.left = x + 'px';
    tt.style.top = yy + 'px';
}
function _mtHideTooltip() {
    const tt = document.getElementById('mk-tooltip');
    if (tt) tt.style.display = 'none';
}

/* ---------------- 초기화 ---------------- */

document.addEventListener('DOMContentLoaded', () => {
    const card = document.getElementById('mk-tier-card');
    if (!card) return;

    // 랭킹 탭에서 카드가 처음 보일 때 한 번 자동 조회 (페이지 크기 1000 으로 7회 안팎)
    if ('IntersectionObserver' in window) {
        const io = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting) && !mtState.results[mtState.mode] && !mtState.loading) {
                io.disconnect();
                loadMakeTenStats();
            }
        });
        io.observe(card);
    }

    // 폭이 바뀌면 차트만 다시 그린다
    if ('ResizeObserver' in window) {
        let lastW = 0;
        new ResizeObserver(() => {
            const w = card.clientWidth;
            if (w && w !== lastW) { lastW = w; _mtDrawCharts(); }
        }).observe(card);
    }
});
