// =====================================================================
// 검수 목록 '검수 책상' — 토끼(검수자)와 개구리(개발자)가 서류더미를 주고받는 장면
// - 수정 필요: 개구리 책상 위 더미 / 수정 완료: 토끼 앞 더미(토끼가 확인해야 넘어감) / 수정 확인: 맨 끝 완료 더미
// - 더미 높이는 개수에 따라 단계별 그림(assets/qa-desk/pile_*, done_*)으로 바뀐다
// - 조연: 고양이(수정 필요가 많을 때 지원), 곰(더미가 넘칠 때), 여우(수정 확인 도장), 노랑이(남은 일이 없을 때 응원)
// - 버전 필터와 무관하게 현재 검수 버전의 작성 기간에 들어오는 항목만 센다
// - script.js 의 updateStateChipCounts() / updateQAInformationUI() 가 window.updateQADesk() 를 호출
// - script.js 의 globalLogs, qaVersionRanges, currentQAInfo 사용
// - 그림은 tools/slice_qa_desk.py 로 assets/qa-desk/src 시트에서 잘라 만든다
// =====================================================================

(function () {
    const HIDE_KEY = 'oneproqa-tug-hidden'; // 줄다리기 시절 '숨기기' 설정을 그대로 이어 쓴다
    const IMG = (name) => `assets/qa-desk/${name}.webp`;

    // 그림 원본 크기(px)와 몸 중심 x — 포즈를 바꿔도 몸이 제자리에 있도록 이 점을 기준으로 놓는다
    const SPRITES = {
        inspector_idle:  { w: 196, h: 290, cx: 101 },
        inspector_throw: { w: 328, h: 286, cx: 250 },
        inspector_pass:  { w: 309, h: 287, cx: 108 },
        inspector_busy:  { w: 258, h: 283, cx: 129 },
        dev_work:  { w: 203, h: 286, cx: 90 },
        dev_swat:  { w: 329, h: 289, cx: 101 },
        dev_tired: { w: 290, h: 275, cx: 79 },
        extra_fox:    { w: 233, h: 285, cx: 150 },
        extra_cat:    { w: 226, h: 277, cx: 113 },
        extra_bear:   { w: 253, h: 283, cx: 140 },
        extra_yellow: { w: 304, h: 277, cx: 152 },
        desk: { w: 342, h: 199 },
        pile_1: { w: 116, h: 54 }, pile_2: { w: 116, h: 85 }, pile_3: { w: 127, h: 119 }, pile_4: { w: 142, h: 166 }, pile_5: { w: 179, h: 222 },
        done_1: { w: 154, h: 90 }, done_2: { w: 153, h: 120 }, done_3: { w: 151, h: 148 }, done_4: { w: 150, h: 175 },
    };
    const CHAR_SCALE = 0.33;  // 캐릭터·책상 (원본 약 290px → 96px)
    const PILE_SCALE = 0.4;   // 서류더미
    const FAR_SCALE = 0.34;   // 멀리 있는 수정 확인 더미

    // 개수 → 더미 단계 (0 이면 더미 없음)
    const PILE_STEPS = [1, 3, 8, 16, 30];   // pile_1 ~ pile_5
    const DONE_STEPS = [1, 10, 30, 60];     // done_1 ~ done_4
    const stepOf = (n, steps) => steps.reduce((s, min, i) => (n >= min ? i + 1 : s), 0);

    const SUPPORT_AT = 16;   // 수정 필요가 이만큼이면 고양이가 지원 온다
    const OVERFLOW_AT = 30;  // 수정 필요가 이만큼이면 곰이 나타나고 개구리가 지친다
    const BUSY_AT = 16;      // 수정 완료가 이만큼이면 토끼가 서류를 끌어안는다

    const LINES = {
        inspector: ['꼼꼼하게 볼게요 🔍', '여기 또 찾았다!', '수정 완료? 확인해볼게요', '깡총! 다음 검수', '당근 하나만… 🥕'],
        dev: ['고치는 중… 🐸', '하나 끝!', '이것도 금방 해요', '커피가 필요해…', '개굴개굴 💻'],
        cat: ['지원 왔어요… 졸려 ☕', '커피 마시고 할게요', '조금만 쉬고…'],
        bear: ['이거 언제 다 해요?!', '배포 일정 지켜요!', '더미가 넘친다고!'],
        fox: ['확인 완료, 쾅! ✅', '배포 준비 OK', '꼼꼼히 도장 찍는 중'],
        yellow: ['다 끝났다~! 🎉', '최고예요!', '배포 가즈아~'],
    };
    const SPARKLES = ['💕', '✨', '⭐', '🌸', '💚'];

    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    // 몸 중심(cx)을 칸 가운데에 맞춘 캐릭터 그림
    function poseStyle(name, scale) {
        const s = SPRITES[name];
        return `height: calc(${(s.h * scale).toFixed(1)}px * var(--u)); left: calc(50% - ${(s.cx * scale).toFixed(1)}px * var(--u));`;
    }
    const sizeStyle = (name, scale) => {
        const s = SPRITES[name];
        return `width: calc(${(s.w * scale).toFixed(1)}px * var(--u)); height: calc(${(s.h * scale).toFixed(1)}px * var(--u));`;
    };

    function actorHtml(kind, pose, scale, extraClass = '') {
        return `<div class="qd-actor ${extraClass}" data-qd="${kind}">
            <img class="qd-pose" data-pose="${pose}" src="${IMG(pose)}" style="${poseStyle(pose, scale)}" alt="" draggable="false">
        </div>`;
    }

    function setPose(actor, pose, scale = CHAR_SCALE) {
        const img = actor?.querySelector('.qd-pose');
        if (!img || img.dataset.pose === pose) return;
        img.dataset.pose = pose;
        img.src = IMG(pose);
        img.setAttribute('style', poseStyle(pose, scale));
    }

    function isHidden() {
        try { return localStorage.getItem(HIDE_KEY) === '1'; } catch (e) { return false; }
    }
    function setHidden(v) {
        try { localStorage.setItem(HIDE_KEY, v ? '1' : '0'); } catch (e) { /* 저장 불가 환경 무시 */ }
    }

    // 그림 미리 받아 두기 (포즈를 바꿀 때 깜빡이지 않게)
    function preload() {
        Object.keys(SPRITES).concat(['paper_plain', 'paper_issue', 'paper_ok']).forEach(n => { new Image().src = IMG(n); });
    }

    function render() {
        const card = document.getElementById('qaDesk');
        if (!card) return null;
        card.innerHTML = `
            <div class="qd-head">
                <span class="qd-title">🗂️ 검수 책상</span>
                <span class="qd-msg" id="qdMsg"></span>
                <span class="qd-scope" id="qdScope"></span>
                <button type="button" class="qd-hide" id="qdHideBtn"></button>
            </div>
            <div class="qd-field" id="qdField">
                <div class="qd-floor"></div>

                <div class="qd-station qd-dev">
                    ${actorHtml('cat', 'extra_cat', CHAR_SCALE * 0.9, 'qd-extra qd-cat')}
                    ${actorHtml('dev', 'dev_work', CHAR_SCALE, 'qd-main')}
                    <div class="qd-desk">
                        <img class="qd-desk-img" src="${IMG('desk')}" style="${sizeStyle('desk', CHAR_SCALE)}" alt="" draggable="false">
                        <div class="qd-pile qd-pile-need" id="qdPileNeed" data-qd="pile-need"></div>
                    </div>
                </div>

                ${actorHtml('bear', 'extra_bear', CHAR_SCALE * 0.9, 'qd-extra qd-bear')}
                ${actorHtml('yellow', 'extra_yellow', CHAR_SCALE * 0.9, 'qd-extra qd-yellow')}

                <div class="qd-station qd-inspect">
                    <div class="qd-pile qd-pile-fixed" id="qdPileFixed" data-qd="pile-fixed"></div>
                    ${actorHtml('inspector', 'inspector_idle', CHAR_SCALE, 'qd-main')}
                </div>

                <div class="qd-station qd-far">
                    ${actorHtml('fox', 'extra_fox', CHAR_SCALE * 0.78, 'qd-extra qd-fox')}
                    <div class="qd-pile qd-pile-done" id="qdPileDone" data-qd="pile-done"></div>
                </div>
            </div>`;

        const applyHidden = (hidden) => {
            card.classList.toggle('collapsed', hidden);
            document.getElementById('qdHideBtn').textContent = hidden ? '보기' : '숨기기';
            hidden ? stopLoop() : startLoop();
        };
        document.getElementById('qdHideBtn').addEventListener('click', () => {
            const next = !card.classList.contains('collapsed');
            setHidden(next);
            applyHidden(next);
        });
        document.getElementById('qdField').addEventListener('click', onFieldTap);
        preload();
        applyHidden(isHidden());
        return card;
    }

    // 더미 하나 그리기: 단계 그림 + 이름표(상태·개수)
    function drawPile(el, count, label, kind) {
        const far = kind === 'done';
        const step = stepOf(count, far ? DONE_STEPS : PILE_STEPS);
        const name = step ? `${far ? 'done' : 'pile'}_${step}` : '';
        const scale = far ? FAR_SCALE : PILE_SCALE;
        if (el.dataset.step !== String(step)) {
            const grew = Number(el.dataset.step || 0) < step && el.dataset.step !== undefined;
            el.dataset.step = String(step);
            el.querySelector('.qd-pile-img')?.remove();
            if (name) {
                el.insertAdjacentHTML('afterbegin', `<img class="qd-pile-img" src="${IMG(name)}" style="${sizeStyle(name, scale)}" alt="" draggable="false">`);
                if (grew) replay(el, 'thud');
            }
        }
        el.classList.toggle('empty', !step);
        let tag = el.querySelector('.qd-tag');
        if (!tag) {
            el.insertAdjacentHTML('beforeend', `<span class="qd-tag qd-tag-${kind}"><span class="qd-tag-label"></span> <b></b></span>`);
            tag = el.querySelector('.qd-tag');
        }
        tag.querySelector('.qd-tag-label').textContent = label;
        tag.querySelector('b').textContent = count;
    }

    // 애니메이션 클래스를 다시 걸어 연속 터치에도 매번 재생
    function replay(el, cls) {
        el.classList.remove(cls);
        void el.offsetWidth;
        el.classList.add(cls);
    }

    // 캐릭터 머리 위 말풍선
    function say(actor, text) {
        actor.querySelector('.qd-bubble')?.remove();
        const bubble = document.createElement('span');
        bubble.className = 'qd-bubble';
        bubble.textContent = text;
        actor.appendChild(bubble);
        bubble.addEventListener('animationend', () => bubble.remove());
    }

    // 누른 자리에서 하트·반짝이가 퐁퐁
    function sparkle(field, x, y) {
        for (let i = 0; i < 3; i++) {
            const s = document.createElement('span');
            s.className = 'qd-sparkle';
            s.textContent = pick(SPARKLES);
            s.style.left = `${x}px`;
            s.style.top = `${y}px`;
            s.style.setProperty('--dx', `${(i - 1) * 18 + (Math.random() * 10 - 5)}px`);
            s.style.animationDelay = `${i * 60}ms`;
            field.appendChild(s);
            s.addEventListener('animationend', () => s.remove());
        }
    }

    function onFieldTap(e) {
        const target = e.target.closest('[data-qd]');
        if (!target) return;
        const field = e.currentTarget;
        const rect = field.getBoundingClientRect();
        sparkle(field, e.clientX - rect.left, e.clientY - rect.top);

        const kind = target.dataset.qd;
        if (kind.startsWith('pile')) {
            replay(target, 'thud');
            return;
        }
        replay(target, kind === 'dev' || kind === 'cat' ? 'wiggle' : 'hop');
        say(target, pick(LINES[kind] || ['!']));
        if (kind === 'inspector') act('throw');
        else if (kind === 'dev' && state.need > 0) act('swat');
    }

    // ---------------- 종이 날리기 ----------------
    const field = () => document.getElementById('qdField');

    // el 의 (fx, fy) 비율 지점을 필드 좌표로
    function pointIn(el, fx, fy) {
        const f = field().getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return { x: r.left - f.left + r.width * fx, y: r.top - f.top + r.height * fy };
    }

    function flyPaper(kind, from, to, onLand) {
        const fld = field();
        const img = document.createElement('img');
        img.className = 'qd-paper';
        img.src = IMG(`paper_${kind}`);
        img.alt = '';
        fld.appendChild(img);
        // 포물선 꼭대기: 거리에 비례하되 높이는 상한을 두고, 무대(qdField) 위쪽 밖으로는 나가지 않게
        // (화면이 넓을수록 거리가 길어져 너무 높이 던지던 문제)
        const dx = Math.abs(to.x - from.x);
        const peakY = Math.max(20, Math.min(from.y, to.y) - Math.min(Math.max(24, dx * 0.35), 60));
        const duration = Math.min(1400, 800 + dx * 0.6); // 먼 거리는 조금 더 천천히
        const spin = (to.x > from.x ? 1 : -1) * (300 + Math.random() * 200);
        const anim = img.animate([
            { transform: `translate(${from.x}px, ${from.y}px) translate(-50%, -50%) rotate(0deg) scale(.7)`, opacity: 0 },
            { opacity: 1, offset: 0.08 },
            { transform: `translate(${(from.x + to.x) / 2}px, ${peakY}px) translate(-50%, -50%) rotate(${spin / 2}deg) scale(1)`, offset: 0.5 },
            { transform: `translate(${to.x}px, ${to.y}px) translate(-50%, -50%) rotate(${spin}deg) scale(.85)`, opacity: 1, offset: 0.92 },
            { transform: `translate(${to.x}px, ${to.y + 4}px) translate(-50%, -50%) rotate(${spin}deg) scale(.8)`, opacity: 0 },
        ], { duration, easing: 'cubic-bezier(.35, .1, .4, 1)' });
        anim.onfinish = () => { img.remove(); onLand?.(); };
    }

    const state = { need: 0, fixed: 0, done: 0 };
    const q = (sel) => document.querySelector(`#qdField ${sel}`);

    // 한 동작: throw(토끼 → 개구리 책상), pass(토끼 → 수정 확인 더미), swat(개구리 → 토끼 앞 더미)
    function act(kind) {
        if (!field()) return;
        const inspector = q('[data-qd="inspector"]');
        const dev = q('[data-qd="dev"]');
        if (kind === 'throw') {
            setPose(inspector, 'inspector_throw');
            const from = pointIn(inspector, 0.2, 0.45);
            const to = pointIn(document.getElementById('qdPileNeed'), 0.5, 0.15);
            flyPaper('issue', from, to, () => replay(document.getElementById('qdPileNeed'), 'thud'));
            setTimeout(() => setPose(inspector, state.fixed >= BUSY_AT ? 'inspector_busy' : 'inspector_idle'), 650);
        } else if (kind === 'pass') {
            setPose(inspector, 'inspector_pass');
            const from = pointIn(inspector, 0.7, 0.35);
            const to = pointIn(document.getElementById('qdPileDone'), 0.55, 0.15);
            flyPaper('ok', from, to, () => {
                replay(document.getElementById('qdPileDone'), 'thud');
                const fox = q('[data-qd="fox"]');
                if (fox && !fox.classList.contains('off')) replay(fox, 'stamp');
            });
            setTimeout(() => setPose(inspector, state.fixed >= BUSY_AT ? 'inspector_busy' : 'inspector_idle'), 650);
        } else if (kind === 'swat') {
            setPose(dev, 'dev_swat');
            const from = pointIn(document.getElementById('qdPileNeed'), 0.5, 0.2);
            const to = pointIn(document.getElementById('qdPileFixed'), 0.5, 0.15);
            flyPaper('plain', from, to, () => replay(document.getElementById('qdPileFixed'), 'thud'));
            setTimeout(() => setPose(dev, state.need >= OVERFLOW_AT ? 'dev_tired' : 'dev_work'), 650);
        }
    }

    // 남은 일에 맞춰 동작을 고른다 (그림 속 놀이일 뿐 실제 상태는 바꾸지 않는다)
    function tick() {
        const choices = [];
        if (state.need > 0 && state.need < OVERFLOW_AT) choices.push('swat', 'swat');
        if (state.need >= OVERFLOW_AT) choices.push('swat');
        if (state.fixed > 0) choices.push('pass', 'pass');
        if (state.need > 0) choices.push('throw');
        if (!choices.length) return;
        act(pick(choices));
    }

    let loop = null;
    function startLoop() {
        if (loop || reducedMotion()) return;
        loop = setInterval(() => {
            const card = document.getElementById('qaDesk');
            if (document.hidden || !card || card.classList.contains('collapsed')) return;
            tick();
        }, 2600);
    }
    function stopLoop() {
        clearInterval(loop);
        loop = null;
    }

    // 상황별 한 줄
    function messageFor({ need, fixed, done }) {
        if (need + fixed + done === 0) return '조용한 사무실… 차 한 잔 하세요 🍵';
        if (need === 0 && fixed === 0) return '🎉 전부 수정 확인! 배포 준비 끝';
        if (need >= OVERFLOW_AT) return '서류 산사태 주의! 개구리가 파묻히는 중 😵';
        if (fixed >= BUSY_AT) return '토끼 앞에 확인할 서류가 쌓였어요 — 수정 확인 부탁해요 🐰';
        if (need === 0) return '개구리 책상은 텅 비었어요. 이제 토끼가 확인할 차례!';
        if (fixed > need) return '수정 완료가 더 많아요 — 토끼가 확인하는 중 🔍';
        return '개구리가 열심히 서류를 쳐내는 중 🐸';
    }

    // 현재 검수 버전의 작성 기간(script.js 의 qaVersionRanges)에 들어오는 요약 데이터
    // 진행 중인 검수 회차가 없으면 가장 최신 버전을 쓴다
    function logsInCurrentVersion() {
        const ranges = typeof qaVersionRanges !== 'undefined' ? qaVersionRanges : [];
        const qaVersion = typeof currentQAInfo !== 'undefined' ? currentQAInfo?.version : null;
        const range = (qaVersion && ranges.find(r => r.version === qaVersion)) || ranges[ranges.length - 1];
        if (!range || typeof globalLogs === 'undefined') return null;

        const from = range.from ? Date.parse(range.from) : -Infinity;
        const to = range.to ? Date.parse(range.to) : Infinity;
        return {
            version: range.version,
            logs: globalLogs.filter(log => {
                const t = Date.parse(log.created_at);
                return t >= from && t < to;
            })
        };
    }

    window.updateQADesk = function () {
        const card = document.getElementById('qaDesk');
        if (!card) return;
        if (!card.firstElementChild) render();

        // 검수 버전·기간을 아직 모르면 이전 상태 유지
        const current = logsInCurrentVersion();
        if (!current) return;

        let need = 0, fixed = 0, done = 0;
        current.logs.forEach(log => {
            const s = (log.state || log.status || '').trim();
            if (s === '수정 필요') need++;
            else if (s === '수정 완료') fixed++;
            else if (s === '수정 확인') done++;
        });
        Object.assign(state, { need, fixed, done });

        drawPile(document.getElementById('qdPileNeed'), need, '수정 필요', 'need');
        drawPile(document.getElementById('qdPileFixed'), fixed, '수정 완료', 'fixed');
        drawPile(document.getElementById('qdPileDone'), done, '수정 확인', 'done');

        const show = (kind, on) => q(`[data-qd="${kind}"]`)?.classList.toggle('off', !on);
        show('cat', need >= SUPPORT_AT);
        show('bear', need >= OVERFLOW_AT);
        show('fox', done > 0);
        show('yellow', need === 0 && fixed === 0 && done > 0);

        setPose(q('[data-qd="dev"]'), need >= OVERFLOW_AT ? 'dev_tired' : 'dev_work');
        setPose(q('[data-qd="inspector"]'), fixed >= BUSY_AT ? 'inspector_busy' : 'inspector_idle');

        document.getElementById('qdMsg').textContent = messageFor(state);
        document.getElementById('qdScope').textContent = `v${current.version} 기준`;
    };

    document.addEventListener('DOMContentLoaded', () => {
        if (render()) window.updateQADesk();
    });
})();
