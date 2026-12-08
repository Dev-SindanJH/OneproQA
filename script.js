const SUPABASE_URL = 'https://lhahvxtirwofvptqdheq.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_4IUFaMgTOLEY4cC-oS3efQ_KVnvWldX'; 
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// 캐시 매니저 참조 (cache-manager.js에서 window.cacheManager로 노출됨)
const cacheManager = window.cacheManager;
const cacheManagerReady = window.cacheManagerReady;

// 전역 변수
let globalLogs = []; // 대시보드/드롭다운용 요약 데이터만 저장
let currentPageLogs = []; // 현재 페이지의 데이터
let totalLogsCount = 0; // 전체(필터링된) 로그 개수
let currentPage = 1;
const itemsPerPage = 10;
let currentBundleCode = ''; // 현재 검수 번들 코드 (안드로이드)
let currentIosBundleCode = ''; // 현재 검수 번들 코드 (iOS)
let currentAppVersion = ''; // 현재 앱 버전
let currentServerInfo = 'dev'; // 현재 서버 환경: 'dev' | 'prod'
let currentQAInfo = null; // 홈에 표시 중인 검수 정보 행
let qaInfoEditTarget = null; // 검수 정보 입력 모달의 수정 대상 행
let dateSortOrder = 'desc'; // 날짜 정렬 순서: 'asc' (오름차순), 'desc' (내림차순), 'none' (정렬 없음)

// 현재 필터 상태 저장
let currentFilters = {
    version: 'all',
    author: 'all',
    content: 'all',
    state: 'all',
    search: ''
};

// 버전별 작성 기간 [{ version, from, to }] — qa_logs 에 버전 컬럼이 없어 작성일로 버전을 구분한다
let qaVersionRanges = [];

// Choices.js 인스턴스 저장
let contentFilterChoices = null;
let mobileContentFilterChoices = null;

// 캐시 관련 헬퍼 함수
async function invalidateLogsCache() {
    console.log('🗑️ QA Logs 캐시 무효화');
    // 페이지별 캐시 삭제를 위해 패턴 매칭 필요 (간단히 전체 삭제)
    // 페이지/카운트 캐시 키는 필터·정렬을 담은 JSON 문자열이므로 저장소 단위로 전체 삭제
    await cacheManager.clearStore('qa_logs');
    await cacheManager.clearStore('qa_logs_page');
    await cacheManager.clearStore('qa_logs_count');
    // 요약 데이터(qa_logs_summary)는 변경분만 applySummaryChange로 반영하므로 여기서 지우지 않음
}

async function invalidateQAInfoCache() {
    console.log('🗑️ QA Information 캐시 무효화');
    const today = new Date().toISOString().split('T')[0];
    await cacheManager.delete('qa_information', today);
}

async function refreshAllData() {
    console.log('🔄 모든 데이터 강제 갱신');
    showToast('데이터를 새로고침하는 중...', 'success');
    await invalidateLogsCache();
    await invalidateQAInfoCache();
    await fetchQAInformation(true);
    await fetchSummaryData(true); // 상태별 카운트(홈/필터 뱃지) 갱신
    localStorage.setItem('last_summary_load_time', Date.now().toString());
    await fetchLogsCount(true); // 카운트 갱신
    await fetchLogs(true); // 현재 페이지 갱신
    showToast('데이터가 새로고침되었습니다!', 'success');
}

/**
 * 필터 조건을 Supabase 쿼리에 적용하는 헬퍼 함수
 * @param {Object} query - Supabase 쿼리 빌더
 * @param {Object} filters - 필터 조건 { version, author, content, state, search }
 * @returns {Object} 필터가 적용된 쿼리
 */
function applyFiltersToQuery(query, filters) {
    // 삭제되지 않은 항목만
    query = query.not('is_delete', 'eq', true);

    // 상태 필터
    if (filters.state && filters.state !== 'all') {
        query = query.eq('state', filters.state);
    }

    // 버전 필터 (해당 버전의 검수 기간에 작성된 항목)
    if (filters.version && filters.version !== 'all') {
        const range = qaVersionRanges.find(r => r.version === filters.version);
        if (range) {
            if (range.from) query = query.gte('created_at', range.from);
            if (range.to) query = query.lt('created_at', range.to);
        }
    }

    // 작성자 필터
    if (filters.author && filters.author !== 'all') {
        query = query.eq('user_name', filters.author);
    }

    // 콘텐츠 필터 (Scene 또는 Popup)
    if (filters.content && filters.content !== 'all') {
        const isPopup = filters.content.startsWith('[팝업]');
        const contentName = isPopup ? filters.content.replace('[팝업] ', '') : filters.content;

        // 한글 이름을 영어 코드로 역변환
        let codeValue = null;
        if (isPopup) {
            // Popup 매핑에서 찾기
            for (const [code, name] of Object.entries(POPUP_NAME_MAP)) {
                if (name === contentName) {
                    codeValue = code;
                    break;
                }
            }
            if (codeValue) {
                query = query.eq('current_popup', codeValue);
            }
        } else {
            // Scene 매핑에서 찾기
            for (const [code, name] of Object.entries(SCENE_NAME_MAP)) {
                if (name === contentName) {
                    codeValue = code;
                    break;
                }
            }
            if (codeValue) {
                query = query.eq('current_scene', codeValue);
            }
        }
    }

    // 검색어 필터
    if (filters.search && filters.search.trim()) {
        const searchTerm = filters.search.trim();
        // PostgREST or() 값은 큰따옴표로 감싸야 쉼표·괄호가 들어가도 깨지지 않음
        const quotedLike = `"%${searchTerm.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}%"`;
        const conditions = [
            `user_description.ilike.${quotedLike}`,
            `developer_comment.ilike.${quotedLike}`
        ];
        // 16진수(+대시)로만 이루어진 경우 ID 앞자리 검색도 함께 수행
        // uuid 컬럼은 ilike 불가 → 앞자리를 0/f로 채운 범위(gte~lte)로 검색
        const hex = searchTerm.replace(/-/g, '').toLowerCase();
        if (/^[0-9a-f]{4,32}$/.test(hex)) {
            const toUuid = h => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
            conditions.push(`and(id.gte.${toUuid(hex.padEnd(32, '0'))},id.lte.${toUuid(hex.padEnd(32, 'f'))})`);
        }
        query = query.or(conditions.join(','));
    }

    return query;
}

/**
 * 총 로그 개수를 조회하는 함수 (필터 적용)
 * @param {boolean} forceRefresh - 강제 새로고침 여부
 * @returns {Promise<number>} 총 개수
 */
async function fetchLogsCount(forceRefresh = false) {
    // 캐시 키 생성 (필터 조건 포함)
    const cacheKey = JSON.stringify(currentFilters);

    // 캐시에서 먼저 시도
    if (!forceRefresh) {
        const cachedCount = await cacheManager.get('qa_logs_count', cacheKey);
        if (cachedCount !== null && cachedCount !== undefined) {
            console.log('✓ Logs Count 캐시에서 로드:', cachedCount);
            totalLogsCount = cachedCount;
            return cachedCount;
        }
    }

    // Supabase에서 개수 조회
    console.log('↓ Logs Count Supabase에서 조회');
    let query = supabaseClient
        .from('qa_logs')
        .select('*', { count: 'exact', head: true });

    // 필터 적용
    query = applyFiltersToQuery(query, currentFilters);

    const { count, error } = await query;

    if (error) {
        console.error('카운트 조회 실패:', error);
        totalLogsCount = 0;
        return 0;
    }

    totalLogsCount = count || 0;

    // 캐시에 저장 (5분 TTL)
    await cacheManager.set('qa_logs_count', cacheKey, totalLogsCount, 5 * 60 * 1000);

    console.log('✓ 총 로그 개수:', totalLogsCount);
    return totalLogsCount;
}

// Scene 이름 매핑 (영어 코드 → 한글)
const SCENE_NAME_MAP = {
    'TitleScene': '타이틀화면',
    'DailyStudyScene': '오늘의학습',
    'MainLobbyScene_v4': '메인 로비',
    'ChallengeScene': '일프로도전',
    'Study_1': '스테이지',
    'StageResultScene': '스테이지 결과 화면',
    'CreateProfileScene': '프로필 생성 화면',
    'MathGalaxyLobby': '매쓰갤럭시 로비',
    'MathGalaxyInGame': '매쓰갤럭시 인게임',
    'MathRun_Lobby': '매쓰랜드런 로비',
    'MathRun_Ingame': '매쓰랜드런 인게임',
    'MathLympics': '매쓰림픽',
    'DiaRankingScene': '다이아랭킹',
    'VideoCenterScene': '비디오센터',
    'LearningResultScene': '학습결과',
    'FreeStudyScene': '자유학습',
    'WorldStudyScene': '연산월드',
    'Speed_TitleScene': '냠냠냠 스피드연산 로비',
    'Speed_PlayScene': '냠냠냠 스피드연산 인게임',
    'Speed_RankingScene': '냠냠냠 스피드연산 랭킹',
    'AILevelTestScene_L1': 'AI 진단평가 L1',
    'AILevelTestScene_L2': 'AI 진단평가 L2',
    'AILevelTestScene_L3': 'AI 진단평가 L3',
    'AILevelTestScene_L3_2': 'AI 진단평가 L3-2',
    'FantasyAvatar_Lobby': '판타지 아바타 로비',
    'FantasyAvatar_Play': '판타지 아바타 꾸미기',
    'Card_SelectMode': '카드게임',
    'IdolAvatarScene': '아이돌 아바타',
    'RunGame_TitleScene': '깨비나라 연산런 로비',
    'Rungame_practice_1': '깨비나라 연산런 인게임',
    'InAppPurchaseScene': '인앱결제 상세페이지',
    'AvatarContestScene': '아바타 콘테스트',
    'VideoPlayScene': '비디오 실행',
    'MakeTenScene': '텐텐팡',
    'MathBattleLobby': '매쓰배틀 로비',
    'MathBattleInGame': '매쓰배틀 인게임'
};

// Popup 이름 매핑 (영어 코드 → 한글)
const POPUP_NAME_MAP = {
    'MyProfilePoP': '내 프로필 팝업',
    'LevelManager': '레벨 변경 팝업',
    'ReviewNoteManager': '오답 노트 팝업',
    'PasswordCheckPoP': '비밀번호 확인 팝업',
    'NoticePopup': '공지사항 팝업',
    'MissionManager': '미션 팝업',
    'SchoolLearningManager': '학교 학습',
    'VoucherPopManager': '이용권등록 팝업',
    'AttendanceCharacterEventPop': '7일 출석 캐릭터 이벤트 팝업',
    'NicknameChangePopup': '닉네임 변경 팝업',
    'LT_L4_HistoryManager': '레벨테스트 히스토리',
    'UpgradePop': '업그레이드 팝업',
    'ProfilePinPoPup': '프로필 비밀번호 팝업',
    'GameRankingManager': '게임 랭킹 팝업',
    'ChangePasswordPop': '비밀번호 변경 팝업',
    'MaintenancePopup': '점검 안내 팝업',
    'SettingManager': '설정 팝업',
    'DeleteAccountPop': '계정 탈퇴 팝업',
    'FriendsAvatarClosetManager': '프렌즈아바타 옷장',
    'LoginSignupUI': '로그인 회원가입 UI',
    'CommonBasePopup': '공통 기본 팝업',
    'PurchaseHistoryPopup': '구매 내역 팝업',
    'PersonalProfileManager': '개인 프로필 변경',
    'AllContentPoPManager': '전체 콘텐츠 팝업',
    'InquiryPop': '문의하기 팝업',
    'FriendsAvatarShopManager': '프렌즈 아바타 상점',
    'LiveContentDownloadUI': '라이브 콘텐츠 다운로드 UI',
    'CalendarManager': '출석 팝업',
    'VideoPlayerPopup': '비디오 팝업',
    'PhoneNumberChangePopup': '전화번호 변경 팝업',
    'ParentCheck_v3': '부모 인증 팝업',
    'DialogManager_v3': '다이아 내역 팝업',
    'LocalizationPopup': '로컬라이징 팝업',
    'StudyStartPoP': '학습 시작 팝업',
    'MessagePopup': '메시지 팝업',
    'PushAlarmTimePopup': '푸시 알림 시간 설정 팝업',
    'AppGuideManager_v3': '앱 가이드 팝업',
    'SelectCountryPop': '국가 선택 팝업',
    'ResourceManagerPop': '리소스 관리자 팝업',
    'SchoolProfileManager': '학교 프로필 변경 팝업'
};

// 코드를 한글 이름으로 변환하는 함수
function getDisplayName(code, isPopup = false) {
    if (!code) return '';
    const map = isPopup ? POPUP_NAME_MAP : SCENE_NAME_MAP;
    return map[code] || code; // 매핑이 없으면 원본 반환
}

/** UI 제어 관련 함수 **/
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebar-overlay');
    const toggleBtn = document.getElementById('sidebar-toggle');

    const isOpen = sidebar.classList.contains('sidebar-open');

    if (isOpen) {
        // 닫기
        sidebar.classList.remove('sidebar-open');
        sidebar.classList.add('sidebar-closed');
        overlay.classList.add('hidden');

        // 햄버거 아이콘 변경
        toggleBtn.innerHTML = '<i class="fas fa-bars text-xl"></i>';
    } else {
        // 열기
        sidebar.classList.remove('sidebar-closed');
        sidebar.classList.add('sidebar-open');

        // 모바일에서는 오버레이 표시
        if (window.innerWidth < 768) {
            overlay.classList.remove('hidden');
        }

        // 햄버거 아이콘 변경
        toggleBtn.innerHTML = '<i class="fas fa-times text-xl"></i>';
    }
}

function showSection(sectionId) {
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.getElementById(sectionId).classList.add('active');
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
    document.getElementById('nav-' + sectionId).classList.add('active');

    // 마스터 데이터 탭 첫 진입 시 자동 로드
    if (sectionId === 'masterdata' && !masterDataCache[currentMasterLang]) {
        loadMasterData(currentMasterLang);
    }

    // 검수 계정 관리 탭 진입 시 자동 로드
    if (sectionId === 'accounts') {
        fetchAccounts();
    }

    // 홈 탭 진입 시 QA 인원 현황 로드
    if (sectionId === 'home') {
        fetchQaMembers();
    }

    // 랭킹 탭 첫 진입 시 자동 조회
    if (sectionId === 'ranking') {
        _renderRankingTypeTabs();
        if (!rankingData) loadRankingData(1);
        // 타이틀/아바타 이름 표시용 마스터 데이터 (없으면 백그라운드 로드 후 재렌더)
        if (!masterDataCache[currentMasterLang]) {
            Promise.resolve(loadMasterData(currentMasterLang))
                .then(() => rerenderRanking())
                .catch(() => {});
        }
    } else {
        _rkStopCountdown();
    }

    // [QAI] 스테이지 검수 탭 첫 진입 시 자동 로드 (stage-audit.js)
    if (sectionId === 'stageaudit' && typeof loadStageAudit === 'function') {
        loadStageAudit(false);
    }

    // API 호출 지도 탭 첫 진입 시 자동 로드 (api-catalog.js)
    if (sectionId === 'apicatalog' && typeof loadApiCatalog === 'function') {
        loadApiCatalog(false);
    }

    // 접속 분석 탭 진입 시 로드·다시 그리기 (ga-analytics.js)
    if (sectionId === 'analytics' && typeof loadGaAnalytics === 'function') {
        loadGaAnalytics(false);
    }

    // 모바일에서 섹션 전환 시 사이드바 자동 닫기
    if (window.innerWidth < 768) {
        const sidebar = document.getElementById('sidebar');
        if (sidebar && sidebar.classList.contains('sidebar-open')) {
            toggleSidebar();
        }
    }
}

function openModal(id) {
    const modal = document.getElementById(id);
    modal.classList.remove('hidden');

    if (id === 'writeModal') {
        const lastAuthor = localStorage.getItem('last_qa_author');
        if (lastAuthor) {
            document.getElementById('write-author').value = lastAuthor;
        }
    }
}

function closeModal(id) {
    const modal = document.getElementById(id);
    modal.classList.add('hidden');

    if (id === 'detailModal') {
        setDetailLinkParam(null);
        const loginPanel = document.getElementById('modal-login-info-section');
        if (loginPanel) loginPanel.classList.add('hidden');
    }

    if (id === 'writeModal') {
        document.getElementById('write-scene-input').value = '';
        document.getElementById('write-desc').value = '';
        document.getElementById('write-image').value = '';
        resetWriteDupState();
    }

    if (id === 'editDescModal') {
        resetEditDupState();
    }

    if (id === 'editDevCommentModal') {
        document.getElementById('edit-dev-comment-text').value = '';
    }

    if (id === 'addEditImageModal') {
        const previewContainer = document.getElementById('aei-preview-container');
        const previewImg = document.getElementById('aei-preview-img');
        const fileInput = document.getElementById('aei-image-input');
        if (previewImg) previewImg.src = '';
        if (previewContainer) previewContainer.classList.add('hidden');
        if (fileInput) fileInput.value = '';
    }
}

function copyContentKey(key, type) {
    // 클립보드에 복사
    navigator.clipboard.writeText(key).then(() => {
        showToast(`${type} 키값이 복사되었습니다: ${key}`, 'success');
    }).catch(err => {
        console.error('복사 실패:', err);
        showToast('복사에 실패했습니다.', 'error');
    });
}

// 주소의 ?id= 를 상세 모달에 열린 항목과 맞춘다 (logId 가 없으면 제거)
function setDetailLinkParam(logId) {
    const url = new URL(window.location.href);
    if (logId) url.searchParams.set('id', logId);
    else url.searchParams.delete('id');
    history.replaceState(null, '', url);
}

// 상세 모달에 열린 항목으로 바로 들어오는 링크 복사
function copyLogLink() {
    const logId = document.getElementById('modal-id').innerText.trim();
    if (!logId) return;
    const link = `${window.location.origin}${window.location.pathname}?id=${encodeURIComponent(logId)}`;
    navigator.clipboard.writeText(link).then(() => {
        showToast('항목 링크가 복사되었습니다.', 'success');
    }).catch(err => {
        console.error('복사 실패:', err);
        showToast('복사에 실패했습니다.', 'error');
    });
}

// ?id= 링크로 들어온 경우 해당 항목의 상세 모달을 연다
async function openSharedLog(logId) {
    showSection('list');
    await openDetailModal(logId);
    if (document.getElementById('detailModal').classList.contains('hidden')) {
        setDetailLinkParam(null);
        showToast('링크의 검수 항목을 찾을 수 없습니다.', 'error');
    }
}

// 상세 모달의 로그를 앱 프로젝트 Claude Code 세션에서 분석하도록 /qa-fix 명령 복사
function copyClaudeFixCommand() {
    const logId = document.getElementById('modal-id').innerText.trim();
    if (!logId) return;
    navigator.clipboard.writeText(`/qa-fix ${logId}`).then(() => {
        showToast('Claude 명령이 복사되었습니다. 앱 프로젝트 세션에 붙여넣으세요.', 'success');
    }).catch(err => {
        console.error('복사 실패:', err);
        showToast('복사에 실패했습니다.', 'error');
    });
}

function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    const bgClass = type === 'success' ? 'bg-slate-800/95' : 'bg-red-500/95';
    const icon = type === 'success' ? 'fa-check-circle text-green-400' : 'fa-exclamation-circle text-white';
    
    toast.className = `${bgClass} text-white px-8 py-4 rounded-2xl shadow-2xl backdrop-blur-md text-sm font-bold flex items-center gap-3 toast-animation-in w-max pointer-events-auto custom-toast-item`;
    toast.innerHTML = `<i class="fas ${icon} text-lg"></i><span>${message}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.remove('toast-animation-in');
        toast.classList.add('toast-animation-out');
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 400);
    }, 2500);
}

function formatKST(dateString) {
    if (!dateString) return '-';
    return new Date(dateString).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function formatRelativeTime(dateString) {
    if (!dateString) return '-';
    const now = new Date();
    const target = new Date(dateString);

    // 정확한 시간 차이 계산
    const diffMs = now - target;
    const diffMinutes = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));

    // 시간을 무시하고 날짜만 비교 (자정 기준)
    const nowDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const targetDate = new Date(target.getFullYear(), target.getMonth(), target.getDate());
    const diffDays = Math.round((nowDate - targetDate) / (1000 * 60 * 60 * 24));

    // 1분 미만
    if (diffMinutes < 1) return '방금 전';

    // 1시간 이내
    if (diffMinutes < 60) return `${diffMinutes}분 전`;

    // 오늘 (24시간 이내)
    if (diffDays === 0) return `${diffHours}시간 전`;

    // 어제
    if (diffDays === 1) return '어제';

    // N일 전
    return `${diffDays}일 전`;
}

// 툴팁 위치 동적 계산
document.addEventListener('DOMContentLoaded', () => {
    // Choices.js 초기화 (콘텐츠 필터 검색 가능하게)
    const contentFilterElement = document.getElementById('contentFilter');
    const mobileContentFilterElement = document.getElementById('mobileContentFilter');

    if (contentFilterElement) {
        contentFilterChoices = new Choices(contentFilterElement, {
            searchEnabled: true,
            searchPlaceholderValue: '검색...',
            noResultsText: '결과 없음',
            itemSelectText: '',
            shouldSort: false,
            position: 'auto'
        });
    }

    if (mobileContentFilterElement) {
        mobileContentFilterChoices = new Choices(mobileContentFilterElement, {
            searchEnabled: true,
            searchPlaceholderValue: '검색...',
            noResultsText: '결과 없음',
            itemSelectText: '',
            shouldSort: false,
            position: 'auto'
        });
    }

    // 툴팁: 글래스 테마 카드의 backdrop-filter 가 position: fixed 의 기준을 카드로 바꿔 위치가 어긋나므로,
    // 원본 span 은 숨기고 body 직속 요소 하나에 내용을 복사해 마우스 옆에 띄운다
    const floatingTooltip = document.createElement('div');
    floatingTooltip.className = 'tooltip-text floating-tooltip';
    document.body.appendChild(floatingTooltip);
    let tooltipSource = null;

    const hideFloatingTooltip = () => {
        tooltipSource = null;
        floatingTooltip.classList.remove('show');
    };

    document.addEventListener('mousemove', (e) => {
        const container = e.target.closest ? e.target.closest('.tooltip-container') : null;
        const source = container ? container.querySelector('.tooltip-text, .tooltip-text-left') : null;
        if (!source) return hideFloatingTooltip();

        if (source !== tooltipSource) {
            tooltipSource = source;
            floatingTooltip.innerHTML = source.innerHTML;
            floatingTooltip.classList.add('show');
        }

        // 기본은 커서 오른쪽 아래(코멘트용 -left 는 왼쪽 아래), 화면 밖으로 나가면 반대편으로
        const gap = 14, margin = 8;
        const w = floatingTooltip.offsetWidth, h = floatingTooltip.offsetHeight;
        const preferLeft = source.classList.contains('tooltip-text-left');
        let x = preferLeft ? e.clientX - w - gap : e.clientX + gap;
        if (x + w > window.innerWidth - margin) x = e.clientX - w - gap;
        if (x < margin) x = Math.min(e.clientX + gap, window.innerWidth - w - margin);
        let y = e.clientY + gap;
        if (y + h > window.innerHeight - margin) y = e.clientY - h - gap;
        floatingTooltip.style.left = `${Math.max(margin, x)}px`;
        floatingTooltip.style.top = `${Math.max(margin, y)}px`;
    });
    document.addEventListener('scroll', hideFloatingTooltip, true);
    document.documentElement.addEventListener('mouseleave', hideFloatingTooltip);

    // Esc: 열려 있는 모달 중 가장 위(z-index 최대, 같으면 DOM상 나중)에 있는 것 하나만 닫기
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || e.isComposing) return; // 한글 입력 조합 중 Esc는 무시
        const openModals = Array.from(document.querySelectorAll('[id$="Modal"]'))
            .filter(m => !m.classList.contains('hidden'));
        if (openModals.length === 0) return;
        const zOf = m => parseInt(getComputedStyle(m).zIndex, 10) || 0;
        const top = openModals.reduce((a, b) => (zOf(b) >= zOf(a) ? b : a));
        e.preventDefault();
        closeModal(top.id);
    });
});

    // 상태 배지
    function getStateBadge(stateValue) {
        const s = (stateValue || '').trim();
        if(s === '수정 필요') return '<span class="whitespace-nowrap inline-block bg-orange-100 text-orange-700 px-3 py-1.5 rounded-md text-[11px] font-black border border-orange-200">수정 필요</span>';
        if(s === '수정 완료') return '<span class="whitespace-nowrap inline-block bg-blue-100 text-blue-700 px-3 py-1.5 rounded-md text-[11px] font-black border border-blue-200">수정 완료</span>';
        if(s === '수정 확인') return '<span class="whitespace-nowrap inline-block bg-green-100 text-green-700 px-3 py-1.5 rounded-md text-[11px] font-black border border-green-200">수정 확인</span>';
        if(s === '보류/패스') return '<span class="whitespace-nowrap inline-block bg-gray-100 text-gray-600 px-3 py-1.5 rounded-md text-[11px] font-black border border-gray-300">보류/패스</span>';
        if(s === '서버 수정 요청') return '<span class="whitespace-nowrap inline-block bg-purple-100 text-purple-700 px-3 py-1.5 rounded-md text-[11px] font-black border border-purple-200">서버 수정 요청</span>';
        if(s === '서버 수정 완료') return '<span class="whitespace-nowrap inline-block bg-teal-100 text-teal-700 px-3 py-1.5 rounded-md text-[11px] font-black border border-teal-200">서버 수정 완료</span>';
        return `<span class="whitespace-nowrap inline-block bg-slate-50 text-slate-500 px-3 py-1.5 rounded-md text-[11px] font-bold border border-slate-200">${s || '신규 등록'}</span>`;
    }

    // 플랫폼별 수정 반영 번들(이 번들부터 확인 가능)을 현재 검수 번들과 비교해 배지로 반환
    function getFixVerifyBadge(log) {
        const state = (log.state || log.status || '').trim();
        if (state !== '수정 완료' && state !== '수정 확인') return '';

        const chip = (cls, icon, text) =>
            `<span class="inline-flex items-center gap-1 ${cls} px-2 py-0.5 rounded-full text-[10px] font-black whitespace-nowrap"><i class="fas ${icon}"></i>${text}</span>`;

        const chips = [
            ['AOS', log.fixed_bundle_android, currentBundleCode],
            ['iOS', log.fixed_bundle_ios, currentIosBundleCode]
        ].filter(([, fixed]) => fixed != null).map(([label, fixed, now]) => {
            const nowBundle = parseInt(now, 10);
            // 확인 대기 중(수정 완료)이고 해당 플랫폼의 현재 검수 번들을 알 때만 확인 가능 여부를 표시
            if (state !== '수정 완료' || isNaN(nowBundle)) {
                return chip('bg-slate-50 text-slate-500 border border-slate-200', 'fa-code-branch', `${label} ${fixed}부터 반영`);
            }
            return nowBundle >= fixed
                ? chip('bg-green-50 text-green-700 border border-green-200', 'fa-check-circle', `${label} ${fixed} 확인 가능`)
                : chip('bg-amber-50 text-amber-700 border border-amber-200', 'fa-hourglass-half', `${label} ${fixed} 확인 불가`);
        });

        return chips.length ? `<div class="mt-1.5 flex flex-wrap gap-1">${chips.join('')}</div>` : '';
    }

    // 번들 입력값 파싱: 빈 값은 null, 0 이상의 정수가 아니면 undefined
    function parseBundleInput(elId) {
        const raw = document.getElementById(elId).value.trim();
        if (!raw) return null;
        const n = Number(raw);
        return Number.isInteger(n) && n >= 0 ? n : undefined;
    }

    // 수정 반영 번들 기본값: 현재 검수 번들의 다음 번들과 마지막으로 입력한 값 중 큰 쪽
    function defaultFixedBundle(nowBundle, storageKey) {
        const candidates = [parseInt(nowBundle, 10) + 1, parseInt(localStorage.getItem(storageKey), 10)].filter(n => !isNaN(n));
        return candidates.length ? Math.max(...candidates) : '';
    }

/** 데이터 로드 및 처리 함수 **/
async function fetchQAInformation(forceRefresh = false) {
    const now = new Date().toISOString(); // 시간까지 포함된 전체 타임스탬프
    const today = now.split('T')[0]; // 캐시 키용 날짜

    // 캐시에서 먼저 시도
    if (!forceRefresh) {
        const cachedData = await cacheManager.get('qa_information', today);
        if (cachedData) {
            console.log('✓ QA Information 캐시에서 로드');
            updateQAInformationUI(cachedData);
            return;
        }
    }

    // 캐시 미스 또는 강제 갱신 - Supabase에서 가져오기
    console.log('↓ QA Information Supabase에서 로드 (최적화: 필요 컬럼만)');
    const { data } = await supabaseClient
        .from('qa_information')
        .select('id,version,round,start_at,end_at,bundleCode,iosBundleCode,serverInfo,created_at')
        .lte('start_at', now)
        .gte('end_at', now)
        .order('created_at', { ascending: false })
        .limit(1);

    // 데이터가 있으면 캐시에 저장 (30분 TTL로 연장)
    if (data && data.length > 0) {
        await cacheManager.set('qa_information', today, data[0], 30 * 60 * 1000);
        updateQAInformationUI(data[0]);
    } else {
        updateQAInformationUI(null);
    }
}

/** 홈 - 검수 일정 히스토리 팝업 (현재 검수 기간이 아닌 회차 포함 전체) **/
let qaHistoryRows = [];
let qaHistoryView = 'list'; // 'list' | 'version' | 'calendar'
let qaHistoryCalMonth = ''; // 달력에 표시 중인 달 'YYYY-MM' (KST)

// ISO 시각 → KST 날짜 키 'YYYY-MM-DD'
function toKstDateKey(iso) {
    return new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function qaHistoryStatus(row) {
    const now = Date.now();
    if (now < new Date(row.start_at).getTime()) return { label: '예정', cls: 'bg-amber-50 text-amber-700 border border-amber-200' };
    if (now > new Date(row.end_at).getTime()) return { label: '종료', cls: 'bg-slate-50 text-slate-500 border border-slate-200' };
    return { label: '진행 중', cls: 'bg-green-50 text-green-700 border border-green-200' };
}

function openQaHistoryModal() {
    qaHistoryCalMonth = toKstDateKey(new Date().toISOString()).slice(0, 7);
    openModal('qaHistoryModal');
    fetchQaHistory();
}

async function fetchQaHistory() {
    const content = document.getElementById('qaHistoryContent');
    const countEl = document.getElementById('qaHistoryCount');
    const message = (html) => `<p class="text-center py-10 text-gray-400 text-sm">${html}</p>`;

    if (!qaHistoryRows.length) content.innerHTML = message('<i class="fas fa-spinner fa-spin mr-2"></i>불러오는 중...');

    const { data, error } = await supabaseClient
        .from('qa_information')
        .select('id,version,round,start_at,end_at,bundleCode,iosBundleCode,serverInfo,created_at')
        .order('start_at', { ascending: false });

    if (error) {
        console.error('검수 일정 히스토리 조회 실패:', error);
        qaHistoryRows = [];
        countEl.textContent = '';
        content.innerHTML = message('히스토리를 불러오지 못했습니다.');
        return;
    }

    qaHistoryRows = data;
    countEl.textContent = `(${data.length}건)`;
    renderQaHistory();
}

function setQaHistoryView(view) {
    qaHistoryView = view;
    renderQaHistory();
}

function renderQaHistory() {
    document.querySelectorAll('[data-qa-history-view]').forEach(btn =>
        btn.classList.toggle('active', btn.dataset.qaHistoryView === qaHistoryView));

    const content = document.getElementById('qaHistoryContent');
    if (!qaHistoryRows.length) {
        content.innerHTML = '<p class="text-center py-10 text-gray-400 text-sm">등록된 검수 일정이 없습니다.</p>';
        return;
    }

    if (qaHistoryView === 'calendar') content.innerHTML = renderQaHistoryCalendar();
    else if (qaHistoryView === 'version') content.innerHTML = renderQaHistoryByVersion();
    else content.innerHTML = renderQaHistoryTable(qaHistoryRows, true);
}

function renderQaHistoryTable(rows, showVersion) {
    const body = rows.map(row => {
        const status = qaHistoryStatus(row);
        const server = row.serverInfo === 'prod' ? '운영서버' : row.serverInfo === 'dev' || !row.serverInfo ? '개발서버' : row.serverInfo;
        const isCurrent = currentQAInfo && currentQAInfo.id === row.id;
        const id = escapeHtml(row.id);

        return `<tr class="cursor-pointer hover:bg-slate-50 transition ${isCurrent ? 'bg-slate-50 font-bold' : ''}" onclick="editQaHistory('${id}')">
            <td class="px-3 py-3 text-center"><span class="inline-flex items-center ${status.cls} px-2 py-0.5 rounded-full text-[10px] font-black">${status.label}</span></td>
            ${showVersion ? `<td class="px-3 py-3 text-center">v${escapeHtml(row.version)}</td>` : ''}
            <td class="px-3 py-3 text-center">${escapeHtml(row.round)}회차</td>
            <td class="px-3 py-3 text-center font-mono">${escapeHtml(row.bundleCode ?? '-')}</td>
            <td class="px-3 py-3 text-center font-mono">${escapeHtml(row.iosBundleCode ?? '-')}</td>
            <td class="px-3 py-3 text-center">${escapeHtml(server)}</td>
            <td class="px-3 py-3 text-slate-500">${formatKST(row.start_at)} ~ ${formatKST(row.end_at)}</td>
            <td class="px-3 py-3 text-center">
                <button type="button" class="text-slate-400 hover:text-blue-600 transition" title="수정" aria-label="수정"><i class="fas fa-pen"></i></button>
            </td>
        </tr>`;
    }).join('');

    return `<div class="overflow-x-auto">
        <table class="w-full table-auto text-left border-collapse text-sm whitespace-nowrap">
            <thead class="bg-slate-50 text-gray-500 text-xs uppercase">
                <tr>
                    <th class="px-3 py-3 font-bold border-b text-center">상태</th>
                    ${showVersion ? '<th class="px-3 py-3 font-bold border-b text-center">버전</th>' : ''}
                    <th class="px-3 py-3 font-bold border-b text-center">회차</th>
                    <th class="px-3 py-3 font-bold border-b text-center">AOS 번들</th>
                    <th class="px-3 py-3 font-bold border-b text-center">iOS 번들</th>
                    <th class="px-3 py-3 font-bold border-b text-center">서버</th>
                    <th class="px-3 py-3 font-bold border-b">검수 기간</th>
                    <th class="px-3 py-3 font-bold border-b text-center">수정</th>
                </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">${body}</tbody>
        </table>
    </div>`;
}

// 버전별 묶음: 높은 버전이 위로
function renderQaHistoryByVersion() {
    const groups = new Map();
    qaHistoryRows.forEach(row => {
        const key = row.version || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    });

    const compareVersion = (a, b) => {
        const pa = a.split('.').map(n => parseInt(n, 10) || 0);
        const pb = b.split('.').map(n => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            if ((pa[i] || 0) !== (pb[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
        }
        return 0;
    };

    return [...groups.keys()].sort(compareVersion).map(version => {
        const rows = groups.get(version);
        const first = rows.reduce((min, r) => r.start_at < min ? r.start_at : min, rows[0].start_at);
        const last = rows.reduce((max, r) => r.end_at > max ? r.end_at : max, rows[0].end_at);

        return `<details open class="mb-4 border border-gray-100 rounded-xl overflow-hidden">
            <summary class="cursor-pointer select-none bg-slate-50 px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span class="text-base font-black text-blue-600">v${escapeHtml(version || '-')}</span>
                <span class="text-xs font-bold text-slate-500">${rows.length}개 회차</span>
                <span class="text-xs text-slate-400 ml-auto">${formatKST(first)} ~ ${formatKST(last)}</span>
            </summary>
            ${renderQaHistoryTable(rows, false)}
        </details>`;
    }).join('');
}

function shiftQaHistoryMonth(delta) {
    const [y, m] = qaHistoryCalMonth.split('-').map(Number);
    qaHistoryCalMonth = delta === 0
        ? toKstDateKey(new Date().toISOString()).slice(0, 7)
        : new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
    renderQaHistory();
}

function renderQaHistoryCalendar() {
    const [y, m] = qaHistoryCalMonth.split('-').map(Number);
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const todayKey = toKstDateKey(new Date().toISOString());
    const dayKey = (day) => `${qaHistoryCalMonth}-${String(day).padStart(2, '0')}`;

    // 이 달에 걸친 회차만, 시작이 빠른 순으로
    const events = qaHistoryRows
        .map(row => ({ row, start: toKstDateKey(row.start_at), end: toKstDateKey(row.end_at) }))
        .filter(e => e.start <= dayKey(daysInMonth) && e.end >= dayKey(1))
        .sort((a, b) => a.row.start_at < b.row.start_at ? -1 : 1);

    // 주 단위로 그려서 한 회차를 여러 날에 걸친 하나의 막대로 잇는다
    const weeks = [];
    for (let weekStart = 1 - firstDow; weekStart <= daysInMonth; weekStart += 7) {
        const from = Math.max(weekStart, 1);
        const to = Math.min(weekStart + 6, daysInMonth);
        const fromKey = dayKey(from);
        const toKey = dayKey(to);
        const laneEnds = []; // 줄(lane)별로 마지막으로 차지한 열 — 겹치는 회차는 다음 줄로 내린다

        const bars = events.filter(e => e.start <= toKey && e.end >= fromKey).map(({ row, start, end }) => {
            const startsHere = start >= fromKey;
            const endsHere = end <= toKey;
            const colStart = (startsHere ? Number(start.slice(8)) : from) - weekStart;
            const colEnd = (endsHere ? Number(end.slice(8)) : to) - weekStart;
            let lane = laneEnds.findIndex(lastCol => lastCol < colStart);
            if (lane === -1) lane = laneEnds.length;
            laneEnds[lane] = colEnd;

            const status = qaHistoryStatus(row);
            const label = `v${row.version} ${row.round}회차`;
            const title = `${label} (${status.label})\n${formatKST(row.start_at)} ~ ${formatKST(row.end_at)}`;
            // 주가 바뀌어도 이어지는 쪽은 모서리를 각지게 두어 계속됨을 표시
            const edges = `${startsHere ? 'rounded-l ml-1' : 'border-l-0'} ${endsHere ? 'rounded-r mr-1' : 'border-r-0'}`;
            return `<button type="button" onclick="editQaHistory('${escapeHtml(row.id)}')" title="${escapeHtml(title)}" style="grid-column: ${colStart + 1} / span ${colEnd - colStart + 1}; grid-row: ${lane + 2};" class="relative z-10 self-center min-w-0 truncate text-left ${status.cls} ${edges} px-1.5 py-0.5 text-[10px] font-bold hover:opacity-70 transition">${escapeHtml(label)}</button>`;
        }).join('');

        let cells = '';
        for (let i = 0; i < 7; i++) {
            const day = weekStart + i;
            const inMonth = day >= 1 && day <= daysInMonth;
            const isToday = inMonth && dayKey(day) === todayKey;
            const dayColor = isToday ? 'text-blue-600 font-black' : i === 0 ? 'text-red-400' : 'text-slate-500';
            cells += `<div class="border-r px-1.5 pt-1 ${!inMonth ? 'bg-slate-50' : isToday ? 'bg-blue-50' : ''}" style="grid-column: ${i + 1}; grid-row: 1 / -1;">
                ${inMonth ? `<p class="text-xs ${dayColor}">${day}${isToday ? ' <span class="text-[10px]">오늘</span>' : ''}</p>` : ''}
            </div>`;
        }

        weeks.push(`<div class="grid grid-cols-7 border-b" style="grid-template-rows: 26px repeat(${laneEnds.length}, 24px) minmax(8px, 1fr); min-height: 92px;">${cells}${bars}</div>`);
    }

    const navBtn = 'bg-white border border-gray-200 text-slate-600 px-3 py-1.5 rounded-lg text-xs font-bold hover:bg-slate-50 transition';
    const legend = [['예정', 'bg-amber-50 text-amber-700 border border-amber-200'], ['진행 중', 'bg-green-50 text-green-700 border border-green-200'], ['종료', 'bg-slate-50 text-slate-500 border border-slate-200']]
        .map(([label, cls]) => `<span class="${cls} px-2 py-0.5 rounded-full text-[10px] font-black">${label}</span>`).join('');

    return `<div class="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div class="flex items-center gap-2">
                <button type="button" onclick="shiftQaHistoryMonth(-1)" class="${navBtn}" aria-label="이전 달"><i class="fas fa-chevron-left"></i></button>
                <p class="text-lg font-black text-slate-800 w-28 text-center">${y}년 ${m}월</p>
                <button type="button" onclick="shiftQaHistoryMonth(1)" class="${navBtn}" aria-label="다음 달"><i class="fas fa-chevron-right"></i></button>
                <button type="button" onclick="shiftQaHistoryMonth(0)" class="${navBtn}">오늘</button>
            </div>
            <div class="flex items-center gap-1.5">${legend}</div>
        </div>
        <div class="overflow-x-auto">
            <div class="min-w-[640px] border-t border-l rounded-lg overflow-hidden">
                <div class="grid grid-cols-7 bg-slate-50 text-xs font-bold text-gray-500 text-center">
                    ${['일', '월', '화', '수', '목', '금', '토'].map(d => `<div class="py-2 border-b border-r">${d}</div>`).join('')}
                </div>
                ${weeks.join('')}
            </div>
        </div>`;
}

function editQaHistory(id) {
    const row = qaHistoryRows.find(r => String(r.id) === String(id));
    if (row) openQaInfoModal(row);
}

/** 홈 - 검수 정보(버전·회차·기간) 직접 입력 **/
// ISO 시각 → datetime-local 입력값 (KST)
function toKstInputValue(iso) {
    if (!iso) return '';
    return new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16);
}

// datetime-local 입력값 (KST) → ISO 시각
function fromKstInputValue(value) {
    return value ? new Date(`${value}:00+09:00`).toISOString() : null;
}

// target: 히스토리 팝업에서 고른 회차. 없으면 홈에 표시 중인 현재 회차를 수정 대상으로 한다
async function openQaInfoModal(target) {
    qaInfoEditTarget = target || currentQAInfo;
    const isEdit = !!qaInfoEditTarget;
    let base = qaInfoEditTarget;
    if (!base) {
        // 진행 중인 회차가 없으면 가장 최근에 등록한 회차의 버전·번들·서버를 기본값으로 사용
        const { data } = await supabaseClient
            .from('qa_information')
            .select('version,bundleCode,iosBundleCode,serverInfo')
            .order('created_at', { ascending: false })
            .limit(1);
        base = (data && data[0]) || {};
    }

    document.getElementById('qa-info-version').value = base.version || '';
    document.getElementById('qa-info-bundle').value = base.bundleCode ?? '';
    document.getElementById('qa-info-bundle-ios').value = base.iosBundleCode ?? '';
    document.getElementById('qa-info-server').value = base.serverInfo === 'prod' ? 'prod' : 'dev';
    document.getElementById('qa-info-round').value = isEdit ? (qaInfoEditTarget.round || '') : '';
    document.getElementById('qa-info-start').value = toKstInputValue(isEdit ? qaInfoEditTarget.start_at : new Date().toISOString());
    document.getElementById('qa-info-end').value = isEdit ? toKstInputValue(qaInfoEditTarget.end_at) : '';

    const updateBtn = document.getElementById('qa-info-update-btn');
    updateBtn.classList.toggle('hidden', !isEdit);
    updateBtn.textContent = target ? '이 회차 수정' : '현재 회차 수정';
    document.getElementById('qa-info-insert-btn').classList.toggle('hidden', !!target);
    document.getElementById('qa-info-mode-desc').textContent = target
        ? `v${target.version} ${target.round}회차 일정을 수정합니다.`
        : isEdit
            ? `현재 진행 중인 ${currentQAInfo.round}회차 정보를 수정하거나, 입력값으로 새 회차를 등록합니다.`
            : '진행 중인 회차가 없습니다. 새 검수 회차를 등록합니다.';

    openModal('qaInfoModal');
}

async function submitQaInfo(mode) {
    const version = document.getElementById('qa-info-version').value.trim().replace(/^v/i, '');
    const bundleRaw = document.getElementById('qa-info-bundle').value.trim();
    const round = document.getElementById('qa-info-round').value.trim().replace(/회차$/, '').trim();
    const serverInfo = document.getElementById('qa-info-server').value;
    const startAt = fromKstInputValue(document.getElementById('qa-info-start').value);
    const endAt = fromKstInputValue(document.getElementById('qa-info-end').value);
    const bundleCode = Number(bundleRaw);
    const iosBundleCode = parseBundleInput('qa-info-bundle-ios');

    if (!version) return showToast('검수 버전을 입력해주세요.', 'error');
    if (!bundleRaw || !Number.isInteger(bundleCode) || bundleCode < 0) return showToast('안드로이드 번들 코드는 0 이상의 정수로 입력해주세요.', 'error');
    if (iosBundleCode === undefined) return showToast('iOS 번들 코드는 0 이상의 정수로 입력해주세요.', 'error');
    if (!round) return showToast('검수 회차를 입력해주세요.', 'error');
    if (!startAt || !endAt) return showToast('검수 시작·종료 일시를 입력해주세요.', 'error');
    if (new Date(endAt) <= new Date(startAt)) return showToast('검수 종료는 시작보다 뒤여야 합니다.', 'error');
    if (mode === 'update' && !qaInfoEditTarget) return showToast('수정할 회차가 없습니다.', 'error');

    const payload = { version, bundleCode, iosBundleCode, round, serverInfo, start_at: startAt, end_at: endAt };
    const buttons = ['qa-info-update-btn', 'qa-info-insert-btn'].map(id => document.getElementById(id));
    buttons.forEach(b => b.disabled = true);

    const { error } = mode === 'update'
        ? await supabaseClient.from('qa_information').update(payload).eq('id', qaInfoEditTarget.id)
        : await supabaseClient.from('qa_information').insert([payload]);

    buttons.forEach(b => b.disabled = false);

    if (error) {
        showToast('저장 실패: ' + error.message, 'error');
        return;
    }

    closeModal('qaInfoModal');
    await invalidateQAInfoCache();
    await fetchQAInformation(true);
    fetchQaHistory();
    fetchQaVersionRanges();

    const now = Date.now();
    const isActive = new Date(startAt).getTime() <= now && now <= new Date(endAt).getTime();
    showToast(isActive
        ? (mode === 'update' ? '검수 정보가 수정되었습니다.' : '새 검수 회차가 등록되었습니다.')
        : '저장되었습니다. 현재 검수 기간이 아니라서 기간이 되면 홈에 표시됩니다.');
}

function updateQAInformationUI(qaInfo) {
    const versionEl = document.getElementById('qaVersion');
    const roundEl = document.getElementById('qaRound');
    const periodEl = document.getElementById('qaPeriod');
    const serverEl = document.getElementById('qaServer');
    const appDownloadBtn = document.getElementById('appDownloadBtn');

    currentQAInfo = qaInfo || null;

    if (qaInfo) {
        // bundleCode 저장
        currentBundleCode = qaInfo.bundleCode || '';
        currentIosBundleCode = qaInfo.iosBundleCode || '';
        // 앱 버전 저장
        currentAppVersion = qaInfo.version || '3.0.0';

        // 버전 표시 (bundleCode 포함)
        if (currentBundleCode && currentIosBundleCode) {
            versionEl.innerText = `v${qaInfo.version} (AOS ${currentBundleCode} · iOS ${currentIosBundleCode})`;
        } else if (currentBundleCode) {
            versionEl.innerText = `v${qaInfo.version} (${currentBundleCode})`;
        } else {
            versionEl.innerText = `v${qaInfo.version}`;
        }

        roundEl.innerText = `${qaInfo.round}회차`;
        periodEl.innerText = `${formatKST(qaInfo.start_at)} ~ ${formatKST(qaInfo.end_at)}`;

        // 서버 정보 및 다운로드 링크 설정
        const serverInfo = qaInfo.serverInfo || 'dev';
        currentServerInfo = serverInfo;
        if (serverInfo === 'dev') {
            serverEl.innerText = '개발서버';
            serverEl.className = 'text-lg font-black text-orange-600';
            //appDownloadBtn.href = 'https://play.google.com/apps/internaltest/4699691061985176904';
            appDownloadBtn.href = 'https://play.google.com/apps/internaltest/4698733065951662135';
        } else if (serverInfo === 'prod') {
            serverEl.innerText = '운영서버';
            serverEl.className = 'text-lg font-black text-green-600';
            appDownloadBtn.href = 'https://play.google.com/store/apps/details?id=com.Mathmaster.OneProMath';
        } else {
            serverEl.innerText = serverInfo;
            serverEl.className = 'text-lg font-black text-slate-700';
            appDownloadBtn.href = '#';
        }
    } else {
        currentBundleCode = '';
        currentIosBundleCode = '';
        currentAppVersion = '3.0.0'; // 기본값
        currentServerInfo = 'dev';
        versionEl.innerText = "없음"; 
        roundEl.innerText = "-"; 
        periodEl.innerText = "-";
        serverEl.innerText = "-";
        serverEl.className = 'text-lg font-black text-slate-700';
        appDownloadBtn.href = '#';
    }

    // 검수 버전이 바뀌면 검수 책상 기준 기간도 바뀜
    if (window.updateQADesk) window.updateQADesk();
}

const STATUS_KEYS = ['수정 필요', '수정 완료', '수정 확인', '보류/패스', '서버 수정 요청', '서버 수정 완료'];

function updateDashboard(logs) {
    const counts = Object.fromEntries(STATUS_KEYS.map(s => [s, 0]));
    logs.forEach(log => {
        const s = (log.state || log.status || '').trim();
        if(counts[s] !== undefined) counts[s]++;
    });
    renderStatusCounts(counts, logs.length);
}

/**
 * 상태별 개수를 count 쿼리로 조회해 홈 카드/필터 뱃지를 갱신 (전체 요약 데이터를 다시 받지 않음)
 */
async function refreshStatusCounts() {
    const base = () => supabaseClient
        .from('qa_logs')
        .select('id', { count: 'exact', head: true })
        .not('is_delete', 'eq', true);

    const results = await Promise.all([base(), ...STATUS_KEYS.map(s => base().eq('state', s))]);
    if (results.some(r => r.error)) {
        console.error('상태별 카운트 조회 실패:', results.find(r => r.error).error);
        updateDashboard(globalLogs); // 실패 시 로컬 요약 데이터 기준으로 표시
        return;
    }

    const counts = Object.fromEntries(STATUS_KEYS.map((s, i) => [s, results[i + 1].count || 0]));
    renderStatusCounts(counts, results[0].count || 0);
}

/**
 * 변경된 행만 요약 데이터(globalLogs)에 반영하고 캐시·드롭다운·카운트를 갱신
 * @param {(logs: Array) => Array} mutate - 기존 요약 배열을 받아 새 배열을 반환
 */
async function applySummaryChange(mutate) {
    globalLogs = mutate(globalLogs);
    await cacheManager.set('qa_logs_summary', 'default', globalLogs, 30 * 60 * 1000);
    updateAuthorDropdown();
    await refreshStatusCounts();
}

function setSummaryState(ids, state) {
    const idSet = new Set(ids);
    return applySummaryChange(logs => logs.map(l => idSet.has(l.id) ? { ...l, state } : l));
}

function renderStatusCounts(counts, total) {
    document.getElementById('cntRevision').innerText = counts['수정 필요'];
    document.getElementById('cntFixed').innerText = counts['수정 완료'];
    document.getElementById('cntVerified').innerText = counts['수정 확인']; 
    document.getElementById('cntHold').innerText = counts['보류/패스'];
    document.getElementById('cntServerRequest').innerText = counts['서버 수정 요청'];
    document.getElementById('cntServerDone').innerText = counts['서버 수정 완료'];
    //const cntServerDone = document.getElementById('cntServerDone');
    //if (cntServerDone) cntServerDone.innerText = counts['서버 수정 완료'];
    // 전역 변수에 카운트 저장
    window.statusCounts = counts;

    window.statusTotal = total;

    updateStateChipCounts();
}

// 선택한 버전의 작성 기간에 해당하는 요약 데이터 (전체 보기면 그대로)
function logsInSelectedVersion() {
    const version = document.getElementById('versionFilter')?.value || 'all';
    const range = qaVersionRanges.find(r => r.version === version);
    if (!range) return globalLogs;

    const from = range.from ? Date.parse(range.from) : -Infinity;
    const to = range.to ? Date.parse(range.to) : Infinity;
    return globalLogs.filter(log => {
        const t = Date.parse(log.created_at);
        return t >= from && t < to;
    });
}

// 상태 필터 칩 숫자: 버전을 고르면 그 버전 안에서의 상태별 개수
function updateStateChipCounts() {
    const version = document.getElementById('versionFilter')?.value || 'all';
    let counts = window.statusCounts || {};
    let total = window.statusTotal ?? 0;

    if (version !== 'all' && qaVersionRanges.some(r => r.version === version)) {
        const logs = logsInSelectedVersion();
        counts = Object.fromEntries(STATUS_KEYS.map(s => [s, 0]));
        logs.forEach(log => {
            const s = (log.state || log.status || '').trim();
            if (counts[s] !== undefined) counts[s]++;
        });
        total = logs.length;
    }

    const chipIds = {
        'scnt-revision': '수정 필요', 'scnt-fixed': '수정 완료', 'scnt-verified': '수정 확인',
        'scnt-hold': '보류/패스', 'scnt-server': '서버 수정 요청', 'scnt-server-done': '서버 수정 완료'
    };
    const scntAll = document.getElementById('scnt-all');
    if (scntAll) scntAll.textContent = total;
    Object.entries(chipIds).forEach(([id, state]) => {
        const el = document.getElementById(id);
        if (el) el.textContent = counts[state] ?? 0;
    });

    // 검수 책상은 버전 필터와 무관하게 현재 검수 버전 기준 (qa-desk.js)
    if (window.updateQADesk) window.updateQADesk();
}

// 버전 변경: 상태 칩 숫자와 콘텐츠 목록을 그 버전 기준으로 다시 맞춘 뒤 목록 조회
function onVersionFilterChange() {
    const contentFilter = document.getElementById('contentFilter');
    if (contentFilter) contentFilter.value = 'all';
    updateStateChipCounts();
    updateContentDropdown();
    applyFilters();
}

function setStateFilter(value) {
    // hidden select 업데이트
    const stateFilter = document.getElementById('stateFilter');
    if (stateFilter) stateFilter.value = value;

    // 모바일 select 동기화
    const mobileStateFilter = document.getElementById('mobileStateFilter');
    if (mobileStateFilter) mobileStateFilter.value = value;

    // 토글 버튼 active 상태 업데이트
    document.querySelectorAll('.state-filter-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.state === value);
    });

    // 콘텐츠 필터를 전체로 초기화 후 현재 상태에 맞게 옵션 갱신
    const contentFilter = document.getElementById('contentFilter');
    if (contentFilter) contentFilter.value = 'all';
    updateContentDropdown();

    applyFilters();
}

function navigateToListWithFilter(state) {
    // 카운트 확인
    const count = window.statusCounts ? window.statusCounts[state] : 0;

    if (count === 0) {
        showToast('항목이 없습니다.', 'error');
        return;
    }

    // 검수 목록 페이지로 이동
    showSection('list');

    // 홈 카드 숫자는 전체 버전 기준이므로 버전 필터를 전체로 되돌림
    document.getElementById('versionFilter').value = 'all';

    // 상태 필터 적용 (토글 버튼 + hidden select 동기화)
    setStateFilter(state);
}

/**
 * 현재 페이지의 로그 데이터를 조회하는 함수 (서버 사이드 페이징)
 * @param {boolean} forceRefresh - 강제 새로고침 여부
 */
async function fetchLogs(forceRefresh = false) {
    const tbody = document.getElementById('logTableBody');
    const mobileContainer = document.getElementById('mobileCardContainer');
    tbody.innerHTML = '<tr><td colspan="8" class="text-center py-8 text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>데이터를 불러오는 중...</td></tr>';
    if (mobileContainer) mobileContainer.innerHTML = '<p class="text-center py-8 text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>데이터를 불러오는 중...</p>';

    // 캐시 키 생성 (페이지 + 필터 + 정렬 조건 포함)
    const cacheKey = JSON.stringify({
        page: currentPage,
        filters: currentFilters,
        sort: dateSortOrder
    });

    // 캐시에서 먼저 시도
    if (!forceRefresh) {
        const cachedData = await cacheManager.get('qa_logs_page', cacheKey);
        if (cachedData) {
            console.log(`✓ 페이지 ${currentPage} 캐시에서 로드 (${cachedData.length}건)`);
            currentPageLogs = cachedData;
            renderTable();
            const checkAll = document.getElementById('checkAll');
            const mobileCheckAll = document.getElementById('mobileCheckAll');
            if (checkAll) checkAll.checked = false;
            if (mobileCheckAll) mobileCheckAll.checked = false;
            return;
        }
    }

    // Supabase에서 페이지별 데이터 조회
    console.log(`↓ 페이지 ${currentPage} Supabase에서 로드`);

    const startIndex = (currentPage - 1) * itemsPerPage;
    const endIndex = startIndex + itemsPerPage - 1;

    let query = supabaseClient
        .from('qa_logs')
        .select('id,user_name,state,current_scene,current_popup,user_description,developer_comment,fixed_bundle_android,fixed_bundle_ios,created_at,updated_at,image_url,is_delete,inAppLogs,login_info,device_info,content_context,screen_history,category,subcategory');

    // 필터 적용
    query = applyFiltersToQuery(query, currentFilters);

    // 정렬 적용
    if (dateSortOrder !== 'none') {
        query = query.order('created_at', { ascending: dateSortOrder === 'asc' });
    }

    // 페이징 적용
    query = query.range(startIndex, endIndex);

    const { data, error } = await query;

    if (error) {
        tbody.innerHTML = `<tr><td colspan="8" class="text-center py-8 text-red-500">실패: ${error.message}</td></tr>`;
        if (mobileContainer) mobileContainer.innerHTML = `<p class="text-center py-8 text-red-500">실패: ${error.message}</p>`;
        return;
    }

    // 데이터를 캐시에 저장 (10분 TTL)
    if (data) {
        currentPageLogs = data;
        await cacheManager.set('qa_logs_page', cacheKey, data, 10 * 60 * 1000);
    } else {
        currentPageLogs = [];
    }

    renderTable();
    const checkAll = document.getElementById('checkAll');
    const mobileCheckAll = document.getElementById('mobileCheckAll');
    if (checkAll) checkAll.checked = false;
    if (mobileCheckAll) mobileCheckAll.checked = false;
}

/**
 * 대시보드 및 드롭다운용 요약 데이터를 조회하는 함수
 * (상태별 카운트, 작성자 목록, 콘텐츠 목록 등)
 */
async function fetchSummaryData(forceRefresh = false) {
    // 캐시에서 먼저 시도
    if (!forceRefresh) {
        const cachedSummary = await cacheManager.get('qa_logs_summary', 'default');
        if (cachedSummary) {
            console.log('✓ Summary 데이터 캐시에서 로드:', cachedSummary.length, '건');
            globalLogs = cachedSummary;
            updateDashboard(globalLogs);
            updateAuthorDropdown();
            return;
        }
    }

    // Supabase에서 요약 데이터 조회 (전체 데이터, 단 필요한 컬럼만)
    // 1000개 제한을 우회하기 위해 페이징으로 모든 데이터 가져오기
    console.log('↓ Summary 데이터 Supabase에서 로드 시작...');

    let allData = [];
    let page = 0;
    const pageSize = 1000;
    let hasMore = true;

    while (hasMore) {
        const startIndex = page * pageSize;
        const endIndex = startIndex + pageSize - 1;

        console.log(`  📄 페이지 ${page + 1} 요청: range(${startIndex}, ${endIndex})`);

        const { data, error } = await supabaseClient
            .from('qa_logs')
            .select('id,user_name,state,current_scene,current_popup,created_at')
            .not('is_delete', 'eq', true)
            .order('created_at', { ascending: false })
            .range(startIndex, endIndex);

        if (error) {
            console.error('❌ Summary 조회 실패:', error);
            break;
        }

        if (data && data.length > 0) {
            allData = allData.concat(data);
            console.log(`  ✓ 페이지 ${page + 1}: ${data.length}건 로드 (누적: ${allData.length}건)`);

            // 다음 페이지가 있는지 확인
            if (data.length < pageSize) {
                console.log(`  ⏹ 마지막 페이지 도달 (${data.length} < ${pageSize})`);
                hasMore = false;
            } else {
                console.log(`  ➡ 다음 페이지 계속...`);
                page++;
            }
        } else {
            console.log(`  ⏹ 데이터 없음 - 종료`);
            hasMore = false;
        }
    }

    globalLogs = allData;
    console.log(`✅ 총 ${globalLogs.length}건의 Summary 데이터 로드 완료`);

    // 캐시에 저장 (30분 TTL)
    await cacheManager.set('qa_logs_summary', 'default', globalLogs, 30 * 60 * 1000);

    updateDashboard(globalLogs);
    updateAuthorDropdown();
}

/**
 * 검수 일정(qa_information)으로 버전별 작성 기간을 만들고 버전 드롭다운을 채운다.
 * 한 버전의 기간은 그 버전의 첫 회차 시작부터 다음 버전의 첫 회차 시작 전까지이며,
 * 가장 오래된 버전은 그 이전 전체를, 최신 버전은 이후 전체를 포함한다.
 */
async function fetchQaVersionRanges() {
    const { data, error } = await supabaseClient
        .from('qa_information')
        .select('version,start_at')
        .order('start_at', { ascending: true });

    if (error) {
        console.error('버전 목록 조회 실패:', error);
        return;
    }

    const starts = [];
    data.forEach(row => {
        if (row.version && !starts.some(s => s.version === row.version)) starts.push({ version: row.version, from: row.start_at });
    });
    qaVersionRanges = starts.map((s, i) => ({
        version: s.version,
        from: i === 0 ? null : s.from,
        to: i === starts.length - 1 ? null : starts[i + 1].from
    }));

    const versionFilter = document.getElementById('versionFilter');
    const mobileVersionFilter = document.getElementById('mobileVersionFilter');
    const versions = qaVersionRanges.map(r => r.version).reverse(); // 최신 버전이 위로
    const selection = versions.includes(versionFilter.value) ? versionFilter.value : 'all';
    const options = (prefix) => versions.map(v => `<option value="${escapeHtml(v)}">${prefix}v${escapeHtml(v)}</option>`).join('');

    versionFilter.innerHTML = '<option value="all">전체 보기</option>' + options('');
    versionFilter.value = selection;
    if (mobileVersionFilter) {
        mobileVersionFilter.innerHTML = '<option value="all">버전: 전체</option>' + options('버전: ');
        mobileVersionFilter.value = selection;
    }
    updateStateChipCounts();
}

function updateAuthorDropdown() {
    const authorFilter = document.getElementById('authorFilter');
    const mobileAuthorFilter = document.getElementById('mobileAuthorFilter');
    const authors = new Set();
    globalLogs.forEach(log => authors.add(log.user_name || '알 수 없음'));

    const currentSelection = authorFilter.value;
    let filterHtml = '<option value="all">전체 보기</option>';
    let mobileFilterHtml = '<option value="all">작성자: 전체</option>';
    authors.forEach(author => {
        filterHtml += `<option value="${author}">${author}</option>`;
        mobileFilterHtml += `<option value="${author}">작성자: ${author}</option>`;
    });
    authorFilter.innerHTML = filterHtml;
    authorFilter.value = currentSelection || 'all';

    if (mobileAuthorFilter) {
        mobileAuthorFilter.innerHTML = mobileFilterHtml;
        mobileAuthorFilter.value = currentSelection || 'all';
    }

    // 콘텐츠 필터 드롭다운 업데이트
    updateContentDropdown();
}

function updateContentDropdown() {
    const contentFilter = document.getElementById('contentFilter');
    const mobileContentFilter = document.getElementById('mobileContentFilter');
    const contents = new Set();

    // 현재 버전·상태 필터에 해당하는 항목만 콘텐츠 목록에 포함
    const currentState = document.getElementById('stateFilter')?.value || 'all';
    const versionLogs = logsInSelectedVersion();
    const logsForContent = currentState === 'all'
        ? versionLogs
        : versionLogs.filter(log => (log.state || log.status || '').trim() === currentState);

    logsForContent.forEach(log => {
        if (log.current_scene) {
            const koreanName = getDisplayName(log.current_scene, false);
            contents.add(koreanName);
        }
        if (log.current_popup) {
            const koreanName = getDisplayName(log.current_popup, true);
            contents.add(`[팝업] ${koreanName}`);
        }
    });

    const currentSelection = contentFilter ? contentFilter.value : 'all';
    const sortedContents = Array.from(contents).sort();

    // 현재 선택이 새 목록에 없으면 'all'로 초기화
    const validSelection = currentSelection === 'all' || sortedContents.includes(currentSelection);
    const finalSelection = validSelection ? currentSelection : 'all';
    if (!validSelection && contentFilter) contentFilter.value = 'all';

    // Choices.js가 초기화되어 있으면 clearStore하고 다시 설정
    if (contentFilterChoices) {
        contentFilterChoices.clearStore();
        contentFilterChoices.setChoices([
            { value: 'all', label: '전체 보기', selected: finalSelection === 'all' },
            ...sortedContents.map(content => ({
                value: content,
                label: content,
                selected: content === finalSelection
            }))
        ], 'value', 'label', true);
    } else if (contentFilter) {
        // Choices.js가 없으면 기본 select 업데이트
        let filterHtml = '<option value="all">전체 보기</option>';
        sortedContents.forEach(content => {
            filterHtml += `<option value="${content}">${content}</option>`;
        });
        contentFilter.innerHTML = filterHtml;
        contentFilter.value = finalSelection;
    }

    // 모바일 콘텐츠 필터 업데이트
    if (mobileContentFilterChoices) {
        mobileContentFilterChoices.clearStore();
        mobileContentFilterChoices.setChoices([
            { value: 'all', label: '콘텐츠: 전체', selected: finalSelection === 'all' },
            ...sortedContents.map(content => ({
                value: content,
                label: `콘텐츠: ${content}`,
                selected: content === finalSelection
            }))
        ], 'value', 'label', true);
    } else if (mobileContentFilter) {
        // Choices.js가 없으면 기본 select 업데이트
        let mobileFilterHtml = '<option value="all">콘텐츠: 전체</option>';
        sortedContents.forEach(content => {
            mobileFilterHtml += `<option value="${content}">콘텐츠: ${content}</option>`;
        });
        mobileContentFilter.innerHTML = mobileFilterHtml;
        mobileContentFilter.value = finalSelection;
    }
}

function syncFilters(type) {
    const authorFilter = document.getElementById('authorFilter');
    const mobileAuthorFilter = document.getElementById('mobileAuthorFilter');
    const contentFilter = document.getElementById('contentFilter');
    const mobileContentFilter = document.getElementById('mobileContentFilter');
    const stateFilter = document.getElementById('stateFilter');
    const mobileStateFilter = document.getElementById('mobileStateFilter');

    if (type === 'version') {
        document.getElementById('versionFilter').value = document.getElementById('mobileVersionFilter').value;
        onVersionFilterChange();
        return;
    } else if (type === 'author' && mobileAuthorFilter) {
        authorFilter.value = mobileAuthorFilter.value;
    } else if (type === 'content' && mobileContentFilter) {
        contentFilter.value = mobileContentFilter.value;
    } else if (type === 'state' && mobileStateFilter) {
        // 모바일 상태 필터 변경 시 토글 버튼과 동기화
        setStateFilter(mobileStateFilter.value);
        return;
    }
    applyFilters();
}

async function applyFilters() {
    // 현재 필터 상태 업데이트
    currentFilters.version = document.getElementById('versionFilter').value;
    const mobileVersionFilter = document.getElementById('mobileVersionFilter');
    if (mobileVersionFilter) mobileVersionFilter.value = currentFilters.version;
    updateStateChipCounts();
    currentFilters.author = document.getElementById('authorFilter').value;
    currentFilters.content = document.getElementById('contentFilter').value;
    currentFilters.state = document.getElementById('stateFilter').value;

    const searchInput = document.getElementById('searchInput');
    currentFilters.search = searchInput ? searchInput.value.trim() : '';

    const clearBtn = document.getElementById('clearSearchBtn');
    if (clearBtn) {
        if (currentFilters.search) {
            clearBtn.classList.remove('hidden');
        } else {
            clearBtn.classList.add('hidden');
        }
    }

    // 페이지를 1로 리셋
    currentPage = 1;

    // 총 개수 다시 조회
    await fetchLogsCount(true);

    // 현재 페이지 데이터 조회
    await fetchLogs(true);

    // 페이지네이션 렌더링
    renderPagination();
}

function onSearchInput() {
    const searchInput = document.getElementById('searchInput');
    const clearBtn = document.getElementById('clearSearchBtn');
    if (clearBtn) {
        if (searchInput && searchInput.value.trim()) {
            clearBtn.classList.remove('hidden');
        } else {
            clearBtn.classList.add('hidden');
        }
    }
}

function clearSearch() {
    const searchInput = document.getElementById('searchInput');
    const clearBtn = document.getElementById('clearSearchBtn');

    if (searchInput) {
        searchInput.value = '';
    }
    if (clearBtn) {
        clearBtn.classList.add('hidden');
    }

    applyFilters();
}

async function toggleDateSort() {
    // 정렬 순서 토글: desc -> asc -> none -> desc
    if (dateSortOrder === 'desc') {
        dateSortOrder = 'asc';
    } else if (dateSortOrder === 'asc') {
        dateSortOrder = 'none';
    } else {
        dateSortOrder = 'desc';
    }

    // 아이콘 업데이트
    const sortIcon = document.getElementById('sortIcon');
    if (sortIcon) {
        if (dateSortOrder === 'desc') {
            sortIcon.className = 'fas fa-sort-down text-blue-600 text-xs';
        } else if (dateSortOrder === 'asc') {
            sortIcon.className = 'fas fa-sort-up text-blue-600 text-xs';
        } else {
            sortIcon.className = 'fas fa-sort text-gray-400 text-xs';
        }
    }

    // 정렬 적용 - 서버에서 다시 가져오기
    currentPage = 1;
    await fetchLogs(true);
    renderPagination();
}

// applySortAndRender 함수는 더 이상 필요 없음 (서버에서 정렬)
// 삭제하거나 주석 처리

function renderTable() {
    refreshDupLinksIfStale();
    const tbody = document.getElementById('logTableBody');
    const mobileContainer = document.getElementById('mobileCardContainer');
    tbody.innerHTML = ''; 
    if (mobileContainer) mobileContainer.innerHTML = '';

    if (currentPageLogs.length === 0) {
        renderPagination();
        tbody.innerHTML = '<tr><td colspan="8" class="text-center py-8 text-gray-400">내역이 없습니다.</td></tr>';
        if (mobileContainer) mobileContainer.innerHTML = '<p class="text-center py-8 text-gray-400">내역이 없습니다.</p>';
        return;
    }

    currentPageLogs.forEach(log => {
        const authorName = log.user_name || '알 수 없음';
        const currentState = (log.state || log.status || '').trim();
        const devComment = log.developer_comment || '<span class="text-gray-300 italic">코멘트 없음</span>';
        const canEditComment = currentState === '수정 완료' || currentState === '보류/패스';

        let actionButtons = '';
        if (currentState === '수정 필요') {
            actionButtons += `<button onclick="openDevProcessModal('${log.id}', '수정 필요')" class="bg-indigo-100 text-indigo-700 hover:bg-indigo-200 border border-indigo-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full mb-1">상태 변경</button>`;
        } else if (currentState === '서버 수정 요청') {
            actionButtons += `<button onclick="openDevProcessModal('${log.id}', '서버 수정 요청')" class="bg-teal-100 text-teal-700 hover:bg-teal-200 border border-teal-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full mb-1">서버 수정 완료</button>`;
        } else if (currentState === '수정 완료') {
            actionButtons += `<button onclick="directUpdateState('${log.id}', '수정 확인')" class="bg-green-100 text-green-700 hover:bg-green-200 border border-green-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full mb-1">수정 확인</button>`;
            actionButtons += `<button onclick="openReRequestModal('${log.id}')" class="bg-orange-100 text-orange-700 hover:bg-orange-200 border border-orange-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full">재수정요청</button>`;
        } else if (currentState === '보류/패스' || currentState === '수정 확인') {
            actionButtons += `<button onclick="openReRequestModal('${log.id}')" class="bg-orange-100 text-orange-700 hover:bg-orange-200 border border-orange-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full">재수정요청</button>`;
        } else if (currentState === '서버 수정 완료') {
            actionButtons += `<button onclick="directUpdateState('${log.id}', '수정 완료')" class="bg-blue-100 text-blue-700 hover:bg-blue-200 border border-blue-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full mb-1">수정 완료</button>`;
            actionButtons += `<button onclick="directUpdateState('${log.id}', '서버 수정 요청')" class="bg-purple-100 text-purple-700 hover:bg-purple-200 border border-purple-200 px-2 py-1.5 rounded shadow-sm text-[10px] font-black transition w-full">서버 수정 요청</button>`;
        }

        // 콘텐츠 정보 생성 (current_scene, current_popup)
        let contentInfo = [];
        let contentTooltip = [];
        if (log.current_scene) {
            const koreanName = getDisplayName(log.current_scene, false);
            contentInfo.push(`<span class="content-badge scene-badge" onclick="copyContentKey('${log.current_scene}', 'Scene')">${koreanName}</span>`);
            contentTooltip.push(`Scene: ${log.current_scene}`);
        }
        if (log.current_popup) {
            const koreanName = getDisplayName(log.current_popup, true);
            contentInfo.push(`<span class="content-badge popup-badge" onclick="copyContentKey('${log.current_popup}', 'Popup')">[팝업] ${koreanName}</span>`);
            contentTooltip.push(`Popup: ${log.current_popup}`);
        }
        const contentText = contentInfo.length > 0 
            ? `<div class="tooltip-container">
                <div>${contentInfo.join('<br>')}</div>
                <span class="tooltip-text">${contentTooltip.join('<br>')}</span>
               </div>` 
            : '-';

        // 스테이지 ID 감지
        const descStageId = extractStageId(log.user_description);
        const stageBadgeHtml = descStageId
            ? `<button onclick="openStageInfoModal(${descStageId})" class="mt-2 inline-flex items-center gap-1.5 bg-blue-50 text-blue-600 border border-blue-200 px-2.5 py-1 rounded-full text-[10px] font-bold hover:bg-blue-100 hover:border-blue-300 transition">
                <i class="fas fa-layer-group text-[9px]"></i>stageId: ${descStageId}
               </button>`
            : '';

        // 데스크탑 테이블 행
        const tr = document.createElement('tr');
        tr.className = 'log-row hover:bg-blue-50/20 transition';
        tr.innerHTML = `
            <td class="px-4 py-4 text-center border-b border-gray-100 row-check-cell">
                <input type="checkbox" class="row-check custom-checkbox" value="${log.id}">
            </td>
            <td class="px-4 py-4 text-center border-b border-gray-100">
                <div class="tooltip-container">
                    <div class="text-xs font-bold text-gray-700">${formatRelativeTime(log.created_at)}</div>
                    ${log.updated_at ? `<div class="text-[10px] text-blue-500 font-medium mt-0.5">${formatRelativeTime(log.updated_at)}</div>` : ''}
                    <span class="tooltip-text">
                        작성: ${formatKST(log.created_at)}<br>
                        ${log.updated_at ? `업데이트: ${formatKST(log.updated_at)}` : '업데이트 없음'}
                    </span>
                </div>
            </td>
            <td class="px-4 py-4 font-semibold text-gray-700 text-center border-b border-gray-100">
                <div>${authorName}</div>
                ${log.login_info ? `<button onclick="openLoginInfoPanel('${log.id}')" class="mt-1.5 inline-flex items-center gap-1 text-[10px] font-bold text-blue-600 bg-blue-50 border border-blue-200 px-2 py-0.5 rounded-full hover:bg-blue-100 transition whitespace-nowrap"><i class="fas fa-user-circle"></i>로그인정보</button>` : ''}
            </td>
            <td class="px-4 py-4 text-center border-b border-gray-100">${getStateBadge(currentState)}</td>
            <td class="px-4 py-4 text-xs text-gray-600 text-center border-b border-gray-100">${contentText}</td>
            <td class="px-4 py-4 text-gray-600 border-b border-gray-100">
                <div class="flex items-start justify-between gap-2 max-w-[100%]">
                    <div class="tooltip-container flex-1 min-w-0">
                        <div class="line-clamp-3 w-full text-[13px] leading-relaxed">${log.user_description || '-'}</div>
                        <span class="tooltip-text">${log.user_description || '-'}</span>
                    </div>
                    <button onclick="openEditDescModal('${log.id}')" class="text-slate-400 hover:text-blue-500 transition shrink-0 p-1 mt-0.5" title="내용 수정"><i class="fas fa-pencil-alt text-xs"></i></button>
                </div>
                ${stageBadgeHtml}
                ${getDupLinkBadge(log.id)}
            </td>
            <td class="px-4 py-4 text-gray-600 border-b border-gray-100 ${canEditComment ? 'cursor-pointer hover:bg-blue-50/30' : ''}" ${canEditComment ? `onclick="openDevCommentEditModal('${log.id}')" title="클릭하여 코멘트 수정"` : ''}>
                <div class="tooltip-container">
                    <div class="line-clamp-3 w-full text-xs leading-relaxed">${log.developer_comment || '<span class="text-gray-300 italic">코멘트 없음</span>'}</div>
                    <span class="tooltip-text-left">${log.developer_comment || '코멘트 없음'}</span>
                </div>
                ${getFixVerifyBadge(log)}
            </td>
            <td class="px-4 py-4 border-b border-gray-100 relative">
                <div class="flex flex-col items-center gap-1 z-10">
                    ${actionButtons}
                    <button onclick="openDetailModal('${log.id}')" class="text-slate-500 hover:text-blue-600 bg-slate-100 hover:bg-slate-200 px-2 py-1.5 rounded w-full text-[10px] font-bold transition shadow-sm mt-1">
                        <i class="fas fa-search-plus mr-1"></i>상세
                    </button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);

        // 모바일 카드
        if (mobileContainer) {
            const card = document.createElement('div');
            card.className = 'mobile-card';

            let mobileActionButtons = '';
            if (currentState === '수정 필요') {
                mobileActionButtons += `<button onclick="openDevProcessModal('${log.id}', '수정 필요')" class="bg-indigo-100 text-indigo-700 border border-indigo-200">상태 변경</button>`;
            } else if (currentState === '서버 수정 요청') {
                mobileActionButtons += `<button onclick="openDevProcessModal('${log.id}', '서버 수정 요청')" class="bg-teal-100 text-teal-700 border border-teal-200">서버 수정 완료</button>`;
            } else if (currentState === '수정 완료') {
                mobileActionButtons += `<button onclick="directUpdateState('${log.id}', '수정 확인')" class="bg-green-100 text-green-700 border border-green-200">수정 확인</button>`;
                mobileActionButtons += `<button onclick="openReRequestModal('${log.id}')" class="bg-orange-100 text-orange-700 border border-orange-200">재수정요청</button>`;
            } else if (currentState === '보류/패스' || currentState === '수정 확인') {
                mobileActionButtons += `<button onclick="openReRequestModal('${log.id}')" class="bg-orange-100 text-orange-700 border border-orange-200">재수정요청</button>`;
            } else if (currentState === '서버 수정 완료') {
                mobileActionButtons += `<button onclick="directUpdateState('${log.id}', '수정 완료')" class="bg-blue-100 text-blue-700 border border-blue-200">수정 완료</button>`;
                mobileActionButtons += `<button onclick="directUpdateState('${log.id}', '서버 수정 요청')" class="bg-purple-100 text-purple-700 border border-purple-200">서버 수정 요청</button>`;
            }

            let mobileImageBtn = log.image_url 
                ? `<button onclick="openImageViewerModal('${log.id}')" class="bg-blue-50 text-blue-700 border border-blue-200"><i class="fas fa-image mr-1"></i>이미지</button>`
                : `<button onclick="openAddEditImageModal('${log.id}', null)" class="bg-slate-50 text-slate-600 border border-slate-200">+이미지</button>`;

            card.innerHTML = `
                <div class="mobile-card-header">
                    <div class="mobile-card-header-left">
                        <input type="checkbox" class="row-check mobile-card-checkbox" value="${log.id}">
                        <span class="mobile-card-author">${authorName}</span>
                    </div>
                    ${getStateBadge(currentState)}
                </div>
                <div class="mobile-card-body">
                    ${contentInfo.length > 0 ? `<div class="text-xs text-indigo-600 font-bold mb-2"><i class="fas fa-map-marker-alt mr-1"></i>${contentInfo.join(' / ')}</div>` : ''}
                    <div class="mobile-card-desc">${log.user_description || '-'}</div>
                    ${descStageId ? `<button onclick="openStageInfoModal(${descStageId})" class="mt-2 inline-flex items-center gap-1.5 bg-blue-50 text-blue-600 border border-blue-200 px-2.5 py-1 rounded-full text-[10px] font-bold hover:bg-blue-100 transition"><i class="fas fa-layer-group text-[9px]"></i>stageId: ${descStageId}</button>` : ''}
                    ${getDupLinkBadge(log.id)}
                    <div class="mobile-card-meta">
                        <span class="mobile-card-meta-item" title="작성: ${formatKST(log.created_at)}"><i class="fas fa-calendar-alt"></i> ${formatRelativeTime(log.created_at)}</span>
                        ${log.updated_at ? `<span class="mobile-card-meta-item text-blue-500" title="업데이트: ${formatKST(log.updated_at)}"><i class="fas fa-sync-alt"></i> ${formatRelativeTime(log.updated_at)}</span>` : ''}
                    </div>
                    ${log.developer_comment ? `<div class="mobile-card-comment ${canEditComment ? 'cursor-pointer hover:bg-blue-50/30 active:bg-blue-100/30 transition' : ''}" ${canEditComment ? `onclick="openDevCommentEditModal('${log.id}')"` : ''}><div class="mobile-card-comment-label">${canEditComment ?'<i class="fas fa-edit mr-1 text-blue-500"></i>' : ''}개발자 코멘트</div>${log.developer_comment}${getFixVerifyBadge(log)}</div>` : ''}
                    <div class="mobile-card-actions">
                        ${mobileActionButtons}
                        ${mobileImageBtn}
                        <button onclick="openDetailModal('${log.id}')" class="bg-slate-100 text-slate-600 border border-slate-200"><i class="fas fa-search-plus mr-1"></i>상세</button>
                        <button onclick="openEditDescModal('${log.id}')" class="bg-slate-100 text-slate-600 border border-slate-200"><i class="fas fa-pencil-alt mr-1"></i>수정</button>
                        ${log.login_info ? `<button onclick="openLoginInfoPanel('${log.id}')" class="bg-blue-50 text-blue-700 border border-blue-200"><i class="fas fa-user-circle mr-1"></i>로그인정보</button>` : ''}
                    </div>
                </div>
            `;
            mobileContainer.appendChild(card);
        }
    });
    renderPagination();
}

function renderPagination() {
    const paginationDiv = document.getElementById('pagination');
    paginationDiv.innerHTML = '';

    const totalItems = totalLogsCount;
    if (totalItems <= itemsPerPage) return;

    const totalPages = Math.ceil(totalItems / itemsPerPage);
    const maxVisiblePages = 10; // 한 번에 보여줄 최대 페이지 수

    // 현재 페이지 그룹 계산 (1-10, 11-20, 21-30...)
    const currentGroup = Math.ceil(currentPage / maxVisiblePages);
    const startPage = (currentGroup - 1) * maxVisiblePages + 1;
    const endPage = Math.min(startPage + maxVisiblePages - 1, totalPages);

    // 이전 버튼
    const prevDisabled = currentPage === 1 ? 'opacity-50 cursor-not-allowed' : 'hover:bg-slate-100';
    paginationDiv.innerHTML += `<button onclick="changePage(${currentPage - 1})" class="px-3 py-1 rounded border border-gray-200 text-slate-600 text-xs font-bold ${prevDisabled}" ${currentPage === 1 ? 'disabled' : ''}><i class="fas fa-chevron-left"></i></button>`;

    // 첫 페이지로 가기 (현재 그룹이 1보다 크면 표시)
    if (startPage > 1) {
        paginationDiv.innerHTML += `<button onclick="changePage(1)" class="px-3 py-1 rounded border bg-white text-slate-600 border-gray-200 hover:bg-slate-50 text-xs font-bold transition">1</button>`;
        if (startPage > 2) {
            paginationDiv.innerHTML += `<span class="px-2 py-1 text-slate-400">...</span>`;
        }
    }

    // 현재 그룹의 페이지 버튼들
    for (let i = startPage; i <= endPage; i++) {
        const activeClass = i === currentPage ? 'bg-blue-500 text-white border-blue-500' : 'bg-white text-slate-600 border-gray-200 hover:bg-slate-50';
        paginationDiv.innerHTML += `<button onclick="changePage(${i})" class="px-3 py-1 rounded border text-xs font-bold transition ${activeClass}">${i}</button>`;
    }

    // 마지막 페이지로 가기 (현재 그룹이 마지막이 아니면 표시)
    if (endPage < totalPages) {
        if (endPage < totalPages - 1) {
            paginationDiv.innerHTML += `<span class="px-2 py-1 text-slate-400">...</span>`;
        }
        paginationDiv.innerHTML += `<button onclick="changePage(${totalPages})" class="px-3 py-1 rounded border bg-white text-slate-600 border-gray-200 hover:bg-slate-50 text-xs font-bold transition">${totalPages}</button>`;
    }

    // 다음 버튼
    const nextDisabled = currentPage === totalPages ? 'opacity-50 cursor-not-allowed' : 'hover:bg-slate-100';
    paginationDiv.innerHTML += `<button onclick="changePage(${currentPage + 1})" class="px-3 py-1 rounded border border-gray-200 text-slate-600 text-xs font-bold ${nextDisabled}" ${currentPage === totalPages ? 'disabled' : ''}><i class="fas fa-chevron-right"></i></button>`;
}

async function changePage(p) {
    const total = Math.ceil(totalLogsCount / itemsPerPage);
    if (p < 1 || p > total) return;

    currentPage = p;

    // 서버에서 해당 페이지 데이터 가져오기
    await fetchLogs();
}

/**
 * ID로 로그를 조회하는 헬퍼 함수 (현재 페이지 또는 서버에서)
 * @param {string} logId - 로그 ID
 * @returns {Promise<Object|null>} 로그 객체 또는 null
 */
async function findLogById(logId) {
    // 현재 페이지에서 먼저 찾기
    let log = currentPageLogs.find(l => l.id === logId);
    if (log) return log;

    // Summary 데이터에서 찾기
    log = globalLogs.find(l => l.id === logId);
    if (log) {
        // Summary 데이터에는 상세 정보가 없을 수 있으므로 서버에서 전체 데이터 조회
        const { data, error } = await supabaseClient
            .from('qa_logs')
            .select('*')
            .eq('id', logId)
            .single();

        if (!error && data) return data;
    }

    // 서버에서 조회
    const { data, error } = await supabaseClient
        .from('qa_logs')
        .select('*')
        .eq('id', logId)
        .single();

    return error ? null : data;
}

function toggleLoginSection(id) {
    const section = document.getElementById(`section-${id}`);
    const chevron = document.getElementById(`chevron-${id}`);
    if (!section) return;
    const isHidden = section.classList.toggle('hidden');
    if (chevron) chevron.style.transform = isHidden ? '' : 'rotate(180deg)';
}

function _renderProfileCard(idx) {
    const cards = window._liProfileCards;
    if (!cards || cards.length === 0) return;
    idx = Math.max(0, Math.min(idx, cards.length - 1));
    window._liProfileIdx = idx;
    const slot = document.getElementById('li-profile-slot');
    if (slot) slot.innerHTML = cards[idx];
    const counter = document.getElementById('li-profile-counter');
    if (counter) counter.textContent = `${idx + 1} / ${cards.length}`;
    const prevBtn = document.getElementById('li-profile-prev');
    const nextBtn = document.getElementById('li-profile-next');
    if (prevBtn) prevBtn.disabled = idx === 0;
    if (nextBtn) nextBtn.disabled = idx === cards.length - 1;
}

function navigateProfile(delta) {
    _renderProfileCard((window._liProfileIdx ?? 0) + delta);
}

/**
 * 로그인 정보 패널에 데이터를 채우는 함수
 * @param {Object|string|null} loginInfoData - login_info 원시 데이터
 */
function populateLoginInfoPanel(loginInfoData) {
    const loginInfoSection = document.getElementById('modal-login-info-section');
    const loginInfoBody = document.getElementById('modal-login-info-body');

    let info = loginInfoData;
    if (typeof info === 'string') {
        try { info = JSON.parse(info); } catch(e) { info = null; }
    }

    if (!info || typeof info !== 'object') {
        loginInfoSection.classList.add('hidden');
        return;
    }

    const acc = info.account || null;
    const license = info.license || null;
    const profiles = Array.isArray(info.profiles) ? info.profiles : [];
    const mainProfileId = info.mainProfileId ?? null;
    const school = info.school || null;
    const classInfo = info.classInfo || null;

    const NULL_TEXT = '<span class="text-slate-300 italic">null</span>';
    const fv = v => (v === null || v === undefined) ? NULL_TEXT : `<span class="font-mono text-slate-700 break-all">${v}</span>`;
    const row = (label, val) => `
        <div class="flex flex-col gap-0.5">
            <span class="text-[9px] font-black text-slate-400 uppercase tracking-widest">${label}</span>
            <span class="text-[11px]">${fv(val)}</span>
        </div>`;

    const LICENSE_TYPE_MAP = {
        '-1': 'Unknown', '0': 'None',
        '1': '일반 결제', '11': '최고관리자 지급', '12': '서포터즈', '13': '이벤트 지급',
        '21': 'SKT 제휴', '31': '공동구매(유저)', '32': '공동구매(관리자)', '33': '이벤트 공동구매',
        '41': '쿠폰 이용권', '42': '전화번호 등록', '43': '7일 무료체험',
        '51': '회원가입 프로모션', '100': '학계/학교 라이선스'
    };
    const GAME_CENTER_LOCK_MAP = { '0': '잠금 해제', '1': '잠금', '2': '오늘학습 후 오픈' };
    const LOCK_MAP = { '0': '잠금 해제', '1': '잠금' };

    // 계정 섹션
    const accSection = acc ? `
        <div class="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5">
            <div class="flex flex-col gap-0.5">
                <span class="text-[9px] font-black text-slate-400 uppercase tracking-widest">AccountID</span>
                <span class="text-[11px] flex items-center gap-1.5">
                    ${fv(acc.accountId)}
                    ${acc.isGuestAccount === true ? '<span class="text-[8px] bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded font-black border border-orange-200">게스트계정</span>' : ''}
                </span>
            </div>
            ${row('이름', acc.name)}
            ${row('아이디(이메일)', acc.id)}
            ${row('비밀번호', acc.password)}
            ${row('전화번호', acc.phoneNumber)}
            ${row('가용 프로필 수', acc.availableProfileCount)}
            ${row('대표 프로필ID', mainProfileId)}
        </div>` : `<div class="text-[10px] text-slate-300 italic">account: null</div>`;

    // 라이선스 섹션
    let licenseSection = '';
    if (license) {
        const typeKey = String(license.type ?? '');
        const typeName = LICENSE_TYPE_MAP[typeKey] ?? `타입 ${typeKey}`;
        const remSec = license.remainingSeconds ?? null;
        let remText = null;
        if (remSec !== null) {
            const d = Math.floor(remSec / 86400);
            const h = Math.floor((remSec % 86400) / 3600);
            const m = Math.floor((remSec % 3600) / 60);
            remText = `${d}일 ${h}시간 ${m}분 (${remSec.toLocaleString()}초)`;
        }
        licenseSection = `
        <div class="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5">
            ${row('타입', license.type !== undefined && license.type !== null ? `${license.type} (${typeName})` : null)}
            ${row('남은 시간', remText)}
        </div>`;
    } else {
        licenseSection = `<div class="text-[10px] text-slate-300 italic">license: null</div>`;
    }

    // 학교 / 반 섹션
    const schoolSection = `
        <div class="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5">
            ${school ? `
                ${row('학교ID', school.schoolId)}
                ${row('학교명', school.name)}` : `<div class="text-[10px] text-slate-300 italic">school: null</div>`}
            ${classInfo ? `
                <div class="border-t border-slate-100 pt-1.5 mt-1.5"></div>
                ${row('반ID', classInfo.classId)}
                ${row('반명', classInfo.name)}
                ${row('학년', classInfo.grade)}` : `<div class="text-[10px] text-slate-300 italic">classInfo: null</div>`}
        </div>`;

    // 프로필 섹션
    const profileCardArr = profiles.map(p => {
        const isMain = p.profileId === mainProfileId;
        const gcLock = GAME_CENTER_LOCK_MAP[String(p.gameCenterLock ?? '')] ?? String(p.gameCenterLock ?? null);
        const dailyLock = LOCK_MAP[String(p.dailyStageCountLock ?? p.dailyStageCountLock === 0 ? p.dailyStageCountLock : '')] ?? null;
        const rnLock = LOCK_MAP[String(p.reviewNoteAccuracyLock ?? '')] ?? null;
        const pushDaysText = Array.isArray(p.pushDays) && p.pushDays.length > 0 ? p.pushDays.join(', ') : (p.pushDays === null ? null : '[]');
        return `<div class="bg-white border ${isMain ? 'border-blue-300 ring-1 ring-blue-200' : 'border-slate-200'} rounded-lg p-2.5 space-y-1">
            <div class="flex items-center justify-between mb-1">
                <span class="text-[11px] font-black text-slate-700">${p.name ?? '<span class="text-slate-300">null</span>'}</span>
                ${isMain ? '<span class="text-[8px] bg-blue-500 text-white px-1.5 py-0.5 rounded font-black">대표</span>' : ''}
            </div>
            ${row('profileId', p.profileId)}
            ${row('코드', p.code)}
            ${row('전화번호', p.phoneNumber)}
            ${row('이메일', p.email)}
            ${row('비밀번호', p.password)}
            ${row('학습리포트', p.isLearningReportEnabled === true ? '활성' : p.isLearningReportEnabled === false ? '비활성' : null)}
            ${row('레벨 범위', p.minLevel !== undefined ? `${p.minLevel} ~ ${p.maxLevel}` : null)}
            ${row('국가 챕터ID', p.nationalChapterId)}
            ${row('ShowingLevel', p.ShowingLevel ?? p.level)}
            ${row('ChapterNumber', p.ChapterNumber ?? p.chapterNumber)}
            ${row('일학습 현황', p.dailyStageCurrentCount !== undefined ? `${p.dailyStageCurrentCount} / ${p.dailyStageTargetCount} (최대 ${p.MaxDailyStudyTargetCount ?? 20})` : null)}
            ${row('일학습 잠금', dailyLock ?? (p.dailyStageCountLock !== undefined ? String(p.dailyStageCountLock) : null))}
            ${row('코인', p.coin !== undefined ? p.coin.toLocaleString() : null)}
            ${row('대표 아바타ID', p.mainFriendsAvatarCharacterId)}
            ${row('게임센터 잠금', gcLock)}
            ${row('오답노트 정확도', p.reviewNoteAccuracy !== undefined ? `${p.reviewNoteAccuracy}%` : null)}
            ${row('오답노트 잠금', rnLock ?? (p.reviewNoteAccuracyLock !== undefined ? String(p.reviewNoteAccuracyLock) : null))}
            ${row('타이틀ID', p.titleId)}
            ${row('국가코드', p.countryCode)}
            ${row('푸시 알림', p.isPushEnabled === true ? '활성' : p.isPushEnabled === false ? '비활성' : null)}
            ${row('푸시 요일', pushDaysText)}
            ${row('푸시 시간', p.pushTime)}
            ${(() => {
                const chars = Array.isArray(p.friendsAvatarCharacters) ? p.friendsAvatarCharacters : [];
                if (chars.length === 0) return '';
                const avatarItemTypeMap = {};
                const avatarItemType1Map = {};
                const avatarItemFileNameMap = {};
                const langOrder = ['ko', 'en', 'ja'];
                for (const lang of langOrder) {
                    const cached = masterDataCache[lang];
                    if (cached) {
                        const items = cached.masterData?.friendsAvatarMasterData?.friendsAvatarItems ?? [];
                        items.forEach(item => {
                            avatarItemTypeMap[item.friendsAvatarItemId] = item.itemInfoType2;
                            avatarItemType1Map[item.friendsAvatarItemId] = item.type1;
                            avatarItemFileNameMap[item.friendsAvatarItemId] = item.fileName;
                        });
                        if (Object.keys(avatarItemTypeMap).length > 0) break;
                    }
                }
                const TYPE1_KO = {
                    BACK_ACCESSORIES: '등 악세서리', HAT: '모자', HEAD_ACCESSORIES: '머리 악세서리',
                    PANTS: '하의', SUIT: '한 벌옷', TOP: '상의', WEAPON: '무기',
                };
                const TYPE1_ORDER = ['HAT', 'HEAD_ACCESSORIES', 'TOP', 'SUIT', 'PANTS', 'BACK_ACCESSORIES', 'WEAPON'];
                const CHARACTER_NAME = ['에러', '뚜이', '나누', '고고', '배로', '라니', '마크'];
                const renderItemId = id => {
                    const type = avatarItemTypeMap[id];
                    const type1 = avatarItemType1Map[id];
                    const fileName = avatarItemFileNameMap[id];
                    const imgPath = (type1 && fileName) ? getAvatarItemImagePath({ type1, fileName }) : null;
                    const isReward = type === 'REWARD';
                    const colorStyle = isReward ? ' style="color:#e91e8c"' : '';
                    const colorCls = isReward ? 'font-bold' : '';
                    if (imgPath) {
                        const allCandidates = getAvatarItemImageCandidates({ type1, fileName });
                        const cAttr = JSON.stringify(allCandidates).replace(/"/g, '&quot;');
                        return `<button class="font-mono text-[10px] ${colorCls} px-1 py-0.5 rounded hover:bg-slate-200 active:bg-slate-300 transition"${colorStyle} onmousedown="showAvatarItemPreview(event,'${imgPath}','${cAttr}')" onmouseup="hideAvatarItemPreview()" onmouseleave="hideAvatarItemPreview()" ontouchstart="showAvatarItemPreview(event,'${imgPath}','${cAttr}')" ontouchend="hideAvatarItemPreview()">${id}</button>`;
                    }
                    return `<span class="font-mono text-[10px] ${colorCls} text-slate-700"${colorStyle}>${id}</span>`;
                };
                const renderItemList = ids => {
                    if (!Array.isArray(ids) || ids.length === 0) return '-';
                    const groups = {};
                    const unknownIds = [];
                    ids.forEach(id => {
                        const t1 = avatarItemType1Map[id];
                        if (t1) { if (!groups[t1]) groups[t1] = []; groups[t1].push(id); }
                        else { unknownIds.push(id); }
                    });
                    if (!Object.keys(groups).length) return ids.map(renderItemId).join('<span class="text-slate-300">, </span>');
                    const sep = '<span class="text-slate-300">, </span>';
                    const lines = [];
                    const orderedKeys = [...TYPE1_ORDER.filter(k => groups[k]), ...Object.keys(groups).filter(k => !TYPE1_ORDER.includes(k))];
                    orderedKeys.forEach(t1 => {
                        lines.push(`<span class="text-slate-400 font-bold">${TYPE1_KO[t1] || t1}:</span> ${groups[t1].map(renderItemId).join(sep)}`);
                    });
                    if (unknownIds.length > 0) lines.push(unknownIds.map(renderItemId).join(sep));
                    return lines.join('<br>');
                };
                const charRows = chars.map(c => `
                    <div class="bg-slate-50 border border-slate-100 rounded p-2 space-y-0.5">
                        <div class="flex items-center gap-1.5 mb-0.5">
                            <span class="text-[14px] font-black text-slate-600">${CHARACTER_NAME[c.friendsAvatarCharacterId]}</span>
                            <div class="flex items-center gap-1">
                                ${c.isOwned ? '<span class="text-[8px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded font-black border border-green-200">보유</span>' : '<span class="text-[8px] bg-slate-100 text-slate-400 px-1.5 py-0.5 rounded font-black border border-slate-200">미보유</span>'}
                                ${c.friendsAvatarCharacterId === p.mainFriendsAvatarCharacterId ? '<span class="text-[8px] bg-yellow-100 text-yellow-700 px-1.5 py-0.5 rounded font-black border border-yellow-200">메인</span>' : ''}
                            </div>
                        </div>
                        <br>
                        <div class="text-[12px] text-slate-500 leading-relaxed"><b>보유 아이템:</b><br> ${renderItemList(c.ownedFriendsAvatarItemIds)}</div>
                        <br>
                        <div class="text-[12px] text-slate-500 leading-relaxed"><b>착용 아이템:</b><br> ${renderItemList(c.equippedFriendsAvatarItemIds)}</div>
                    </div>`).join('');
                return `<div class="flex flex-col gap-0.5"><span class="text-[9px] font-black text-slate-400 uppercase tracking-widest">아바타 캐릭터 (${chars.length}개)</span><div class="space-y-1 mt-0.5">${charRows}</div></div>`;
            })()}
        </div>`;
    });

    const _mkSec = (id, icon, title, content, open = false) => `
        <div class="border border-slate-100 rounded-xl overflow-hidden mb-2">
            <button onclick="toggleLoginSection('${id}')" class="w-full flex items-center justify-between px-3 py-2 bg-slate-50 hover:bg-slate-100 transition text-left">
                <span class="flex items-center gap-1.5 text-[10px] font-black text-slate-500 uppercase tracking-widest">
                    <i class="${icon}"></i>${title}
                </span>
                <i id="chevron-${id}" class="fas fa-chevron-down text-slate-400 text-[10px] transition-transform duration-200" style="${open ? 'transform:rotate(180deg)' : ''}"></i>
            </button>
            <div id="section-${id}" class="${open ? '' : 'hidden'} px-3 pt-2 pb-3">
                ${content}
            </div>
        </div>`;

    const profileCarouselHtml = profiles.length > 0 ? `
        <div class="flex items-center gap-2 mb-3">
            <button id="li-profile-prev" onclick="navigateProfile(-1)" class="w-7 h-7 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 disabled:opacity-30 transition" disabled>
                <i class="fas fa-chevron-left text-[10px]"></i>
            </button>
            <span id="li-profile-counter" class="flex-1 text-center text-[11px] font-bold text-slate-500">1 / ${profiles.length}</span>
            <button id="li-profile-next" onclick="navigateProfile(1)" class="w-7 h-7 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 disabled:opacity-30 transition" ${profiles.length <= 1 ? 'disabled' : ''}>
                <i class="fas fa-chevron-right text-[10px]"></i>
            </button>
        </div>
        <div id="li-profile-slot"></div>`
        : '<div class="text-[10px] text-slate-300 italic">프로필 없음</div>';

    loginInfoBody.innerHTML =
        _mkSec('acc', 'fas fa-user text-blue-500', 'Account', accSection, true) +
        _mkSec('lic', 'fas fa-id-card text-orange-500', 'License', licenseSection, false) +
        _mkSec('sch', 'fas fa-school text-green-500', 'School / Class', schoolSection, false) +
        _mkSec('pro', 'fas fa-users text-purple-500', `Profiles (${profiles.length}개)`, profileCarouselHtml, true);

    loginInfoSection.classList.remove('hidden');

    window._liProfileCards = profileCardArr;
    const mainProfileIdx = profiles.findIndex(p => p.profileId === mainProfileId);
    window._liProfileIdx = 0;
    if (profiles.length > 0) {
        _renderProfileCard(mainProfileIdx >= 0 ? mainProfileIdx : 0);
    }
}

/**
 * 로그인 정보 패널만 독립적으로 여는 함수 (상세 모달 없이)
 * @param {string} logId - 로그 ID
 */
async function openLoginInfoPanel(logId) {
    const log = await findLogById(logId);
    if (!log || !log.login_info) {
        showToast('로그인 정보가 없습니다.', 'error');
        return;
    }
    populateLoginInfoPanel(log.login_info);
}

/** 모달 비즈니스 로직 **/
async function openDetailModal(logId) {
    const log = await findLogById(logId); 
    if (!log) return;

    document.getElementById('modal-id').innerText = log.id; 
    document.getElementById('modal-author').innerText = log.user_name || '알 수 없음';
    document.getElementById('modal-date').innerText = formatKST(log.created_at); 
    document.getElementById('modal-status').innerHTML = getStateBadge(log.state || log.status);
    document.getElementById('modal-description').innerText = log.user_description || '내용 없음';

    // 캡처 이미지 표시 (목록에서 캡처 컬럼이 빠졌으므로 이미지가 없으면 여기서 추가)
    const modalImage = document.getElementById('modal-image');
    const imageAddBtn = document.getElementById('modal-image-add-btn');
    modalImage.dataset.logId = log.id;
    if (log.image_url) {
        modalImage.src = log.image_url;
        document.getElementById('modal-image-wrap').classList.remove('hidden');
        imageAddBtn.classList.add('hidden');
    } else {
        modalImage.removeAttribute('src');
        document.getElementById('modal-image-wrap').classList.add('hidden');
        imageAddBtn.classList.remove('hidden');
    }

    // 검수 환경(디바이스) 정보 표시
    const deviceSection = document.getElementById('modal-device-section');
    const deviceInfoEl = document.getElementById('modal-device-info');
    let device = log.device_info;
    try { if (typeof device === 'string') device = JSON.parse(device); } catch (e) { device = null; }
    if (device && Object.values(device).some(v => v)) {
        const chip = (icon, value, extraCls = 'bg-slate-50 text-slate-600 border-slate-200') =>
            value ? `<span class="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${extraCls}"><i class="fas ${icon} text-[10px] opacity-60"></i>${value}</span>` : '';
        const versionText = device.app_version ? `v${device.app_version}${device.bundle_code ? ` (${device.bundle_code})` : ''}` : '';
        const serverCls = device.server === 'PROD' ? 'bg-red-50 text-red-600 border-red-200' : 'bg-purple-50 text-purple-600 border-purple-200';
        deviceInfoEl.innerHTML =
            chip('fa-code-branch', versionText, 'bg-blue-50 text-blue-700 border-blue-200') +
            chip('fa-server', device.server, serverCls) +
            chip('fa-mobile-screen', device.device_model) +
            chip('fa-microchip', device.os) +
            chip('fa-expand', device.screen) +
            chip('fa-language', device.language);
        deviceSection.classList.remove('hidden');
    } else {
        deviceSection.classList.add('hidden');
    }

    renderContentContext(log);
    renderScreenHistory(log);

    // 로그인 정보 표시
    populateLoginInfoPanel(log.login_info);

    // 개발자 코멘트 표시
    const devCommentSection = document.getElementById('modal-dev-comment-section');
    const modalDevComment = document.getElementById('modal-dev-comment');
    if (log.developer_comment) {
        modalDevComment.innerText = log.developer_comment;
        devCommentSection.classList.remove('hidden');
    } else {
        devCommentSection.classList.add('hidden');
    }

    // 수정 확인 가능 여부 배지 (컨테이너가 없으면 코멘트 아래에 동적 생성)
    let fixBadgeEl = document.getElementById('modal-fix-verify-badge');
    if (!fixBadgeEl) {
        fixBadgeEl = document.createElement('div');
        fixBadgeEl.id = 'modal-fix-verify-badge';
        modalDevComment.insertAdjacentElement('afterend', fixBadgeEl);
    }
    fixBadgeEl.innerHTML = getFixVerifyBadge(log);

    // AI 가 오해 안내를 보여 줬는데도 올린 검수 — 개발자가 '이미 안내한 건'인지 바로 알게
    let knownBadgeEl = document.getElementById('modal-known-badge');
    if (!knownBadgeEl) {
        knownBadgeEl = document.createElement('div');
        knownBadgeEl.id = 'modal-known-badge';
        fixBadgeEl.insertAdjacentElement('afterend', knownBadgeEl);
    }
    const seenKnown = log.ai_dup_check && log.ai_dup_check.known;
    knownBadgeEl.innerHTML = seenKnown ? `
        <div class="mt-3 bg-amber-50 border border-amber-300 rounded-lg p-3 text-sm text-amber-900 leading-relaxed">
            <i class="fas fa-lightbulb mr-1"></i><b>오해 안내를 보고도 올린 검수</b> · ${escapeHtml(seenKnown.title || '')}
            ${seenKnown.reason ? `<div class="text-indigo-600 mt-1">AI: ${escapeHtml(seenKnown.reason)}</div>` : ''}
        </div>` : '';

    // 상태별 액션 버튼 생성
    const actionButtonsContainer = document.getElementById('modal-action-buttons');
    const currentState = (log.state || log.status || '').trim();
    let actionButtonsHtml = '';

    if (currentState === '수정 필요') {
        actionButtonsHtml = `<button onclick="openDevProcessModal('${log.id}', '수정 필요')" class="bg-indigo-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-indigo-700 transition text-sm shadow-md"><i class="fas fa-check-circle mr-1"></i>상태 변경</button>`;
    } else if (currentState === '서버 수정 요청') {
        actionButtonsHtml = `<button onclick="closeModal('detailModal'); openDevProcessModal('${log.id}', '서버 수정 요청')" class="bg-teal-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-teal-700 transition text-sm shadow-md"><i class="fas fa-server mr-1"></i>서버 수정 완료</button>`;
    } else if (currentState === '수정 완료') {
        actionButtonsHtml = `
            <button onclick="directUpdateStateFromModal('${log.id}', '수정 확인')" class="bg-green-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-green-700 transition text-sm shadow-md"><i class="fas fa-check-double mr-1"></i>수정 확인</button>
            <button onclick="openReRequestModal('${log.id}')" class="bg-orange-500 text-white px-5 py-2 rounded-xl font-bold hover:bg-orange-600 transition text-sm shadow-md"><i class="fas fa-exclamation-triangle mr-1"></i>재수정요청</button>
        `;
    } else if (currentState === '보류/패스' || currentState === '수정 확인') {
        actionButtonsHtml = `<button onclick="openReRequestModal('${log.id}')" class="bg-orange-500 text-white px-5 py-2 rounded-xl font-bold hover:bg-orange-600 transition text-sm shadow-md"><i class="fas fa-exclamation-triangle mr-1"></i>재수정요청</button>`;
    } else if (currentState === '서버 수정 완료') {
        actionButtonsHtml = `
            <button onclick="directUpdateStateFromModal('${log.id}', '수정 완료')" class="bg-blue-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-blue-700 transition text-sm shadow-md"><i class="fas fa-check mr-1"></i>수정 완료</button>
            <button onclick="directUpdateStateFromModal('${log.id}', '서버 수정 요청')" class="bg-purple-500 text-white px-5 py-2 rounded-xl font-bold hover:bg-purple-600 transition text-sm shadow-md"><i class="fas fa-server mr-1"></i>서버 수정 요청</button>
        `;
    }
    // 오류가 아닌데 반복되는 질문이면 오해 안내로 등록 (다음부터 보내기 전에 AI 가 먼저 설명한다)
    if (document.getElementById('knownAnswersModal')) {
        actionButtonsHtml += `<button onclick="openKnownAnswersFromLog('${log.id}')" class="bg-amber-500 text-white px-5 py-2 rounded-xl font-bold hover:bg-amber-600 transition text-sm shadow-md" title="오류가 아닌데 같은 질문이 반복되면 등록해 두세요. 다음부터 검수를 보내기 전에 AI 가 이 설명을 먼저 보여 줘요"><i class="fas fa-lightbulb mr-1"></i>오해 안내로 등록</button>`;
    }
    actionButtonsContainer.innerHTML = actionButtonsHtml;

    const timelineEl = document.getElementById('modal-timeline');
    timelineEl.innerHTML = '';

    await ensureRewardLookup();

    let logs = [];
    try { logs = typeof log.inAppLogs === 'string' ? JSON.parse(log.inAppLogs) : (log.inAppLogs || []); } catch (e) { console.error(e); }

    if (logs.length === 0) {
        timelineEl.innerHTML = '<p class="text-gray-400 italic text-sm pl-8 py-4">기록된 인앱 로그가 없습니다.</p>';
    } else {
        logs.sort((a, b) => new Date(b.logTime) - new Date(a.logTime));
        logs.forEach((item, index) => {
            const timeStr = item.logTime ? new Date(item.logTime).toLocaleTimeString('ko-KR', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '--:--:--';
            let config = { icon: 'fa-info-circle', color: 'text-slate-400', bgColor: 'bg-slate-400', label: 'INFO' };
            let headerContent = '';
            let detailContent = '';
            let hasGrantedReward = false;

            if (item.logType === 'API' || item.logType === 2) {
                config = { icon: 'fa-network-wired', color: 'text-emerald-500', bgColor: 'bg-emerald-500', label: 'API' };
                const raw = item.logContent;
                const methodMatch = raw.match(/^\[(GET|POST|PUT|DELETE|PATCH)\]/);
                const method = methodMatch ? methodMatch[1] : 'API';
                let url = raw.replace(`[${method}]`, '').trim().split('Request:')[0].split('Elapsed:')[0].split('Response')[0].trim();

                const elapsedMatch = raw.match(/Elapsed:\s*([\d.]+)s/);
                const elapsedSec = elapsedMatch ? parseFloat(elapsedMatch[1]) : null;
                const elapsedBadge = elapsedSec !== null
                    ? `<span class="text-[10px] font-black ml-2 whitespace-nowrap ${elapsedSec >= 2 ? 'text-red-500' : elapsedSec >= 1 ? 'text-amber-500' : 'text-slate-400'}"><i class="fas fa-stopwatch mr-0.5"></i>${elapsedMatch[1]}s</span>`
                    : '';

                let resMatch = raw.match(/Response\[(\d+)\]:\s*([\s\S]*)$/);
                // 응답에 보상 내용이 있으면 헤더 배지 + 전용 패널로 따로 보여준다
                const apiRewards = resMatch ? extractApiRewards(resMatch[2]) : null;
                hasGrantedReward = !!apiRewards && apiRewards.granted.length > 0;

                headerContent = `<div class="flex items-start"><span class="method-badge bg-emerald-100 text-emerald-700 mt-0.5">${method}</span><span class="text-[11px] font-bold text-slate-700 break-all leading-relaxed flex-1">${url}</span>${renderRewardBadge(apiRewards)}${elapsedBadge}</div>`;

                const formatJson = (s) => { try { return JSON.stringify(JSON.parse(s.trim()), null, 2); } catch(e) { return s; } };
                let reqPart = raw.includes('Request:') ? `<div class="json-label"><i class="fas fa-arrow-right"></i> REQUEST</div><pre class="json-block">${formatJson(raw.split('Request:')[1].split('Elapsed:')[0].split('Response')[0])}</pre>` : '';
                let resPart = resMatch ? `<div class="json-label mt-2"><span><i class="fas fa-arrow-left"></i> RESPONSE</span><span class="${resMatch[1].startsWith('2')?'text-emerald-500':'text-red-500'} font-black">HTTP ${resMatch[1]}</span></div><pre class="json-block">${formatJson(resMatch[2])}</pre>` : '';
                detailContent = `<div class="mt-3 border-t border-slate-100 pt-3">${renderRewardPanel(apiRewards, rewardLookup)}${reqPart}${resPart}</div>`;
            } else {
                if (item.logType === 'Scene' || item.logType === 0) config = { icon: 'fa-film', color: 'text-blue-500', bgColor: 'bg-blue-500', label: 'SCENE' };
                else if (item.logType === 'Popup' || item.logType === 1) config = { icon: 'fa-clone', color: 'text-purple-500', bgColor: 'bg-purple-500', label: 'POPUP' };
                else if (item.logType === 'Exception' || item.logType === 3) config = { icon: 'fa-exclamation-triangle', color: 'text-red-500', bgColor: 'bg-red-500', label: 'ERROR' };
                else if (item.logType === 'Input' || item.logType === 4) {
                    // 탭 기록은 버튼 라벨이 그대로 들어오므로 이스케이프해서 표시
                    config = { icon: 'fa-hand-pointer', color: 'text-amber-500', bgColor: 'bg-amber-500', label: 'TAP' };
                    headerContent = `<span class="text-[12px] text-slate-700 font-medium truncate flex-1">${escapeHtml(item.logContent)}</span>`;
                    detailContent = `<div class="mt-2 text-[12px] text-slate-600 bg-slate-50 p-3 rounded border border-dashed whitespace-pre-wrap">${escapeHtml(item.logContent)}</div>`;
                }
                headerContent ||= `<span class="text-[12px] text-slate-700 font-medium truncate flex-1">${item.logContent}</span>`;
                detailContent ||= `<div class="mt-2 text-[12px] text-slate-600 bg-slate-50 p-3 rounded border border-dashed whitespace-pre-wrap">${item.logContent}</div>`;
            }

            const isTap = item.logType === 'Input' || item.logType === 4;
            const logRow = document.createElement('div');
            logRow.className = `relative pl-8 pb-4 group tl-row${isTap ? ' tl-row-tap' : ''}${hasGrantedReward ? ' tl-row-reward' : ''}`;
            logRow.innerHTML = `
                <div class="absolute left-0 top-1 w-6 h-6 rounded-full ${config.bgColor} flex items-center justify-center z-10 border-2 border-white"><i class="fas ${config.icon} text-[10px] text-white"></i></div>
                <div class="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden transition-all">
                    <div class="p-3 flex justify-between items-center cursor-pointer hover:bg-slate-50" onclick="toggleLogDetail('${index}')">
                        <div class="flex flex-col flex-1 min-w-0"><span class="text-[9px] font-black ${config.color} uppercase mb-0.5">${config.label}</span><div class="flex items-center">${headerContent}</div></div>
                        <div class="flex items-center gap-3 ml-2">${item.logCount > 1 ? `<span class="text-[9px] font-black text-white bg-red-400 rounded-full px-1.5 py-0.5" title="${item.logCount}회 반복 발생">×${item.logCount}</span>` : ''}<span class="text-[10px] font-mono text-slate-400">${timeStr}</span><i class="fas fa-chevron-down text-[10px] text-slate-300 transition-transform duration-300" id="icon-${index}"></i></div>
                    </div>
                    <div id="extra-${index}" class="hidden px-3 pb-3 bg-white">${detailContent}</div>
                </div>`;
            timelineEl.appendChild(logRow);
        });

        // TAP만 있는 로그에서 TAP을 숨겼을 때 보여줄 안내
        const tapOnlyEmpty = document.createElement('p');
        tapOnlyEmpty.id = 'timeline-tap-empty';
        tapOnlyEmpty.className = 'hidden text-gray-400 italic text-sm pl-8 py-4';
        tapOnlyEmpty.textContent = 'TAP 외에 표시할 로그가 없습니다.';
        timelineEl.appendChild(tapOnlyEmpty);
    }

    const tapCount = logs.filter(item => item.logType === 'Input' || item.logType === 4).length;
    document.getElementById('timeline-tap-count').textContent = tapCount;
    const tapToggle = document.getElementById('timeline-tap-toggle');
    tapToggle.checked = getTimelineTapPref();
    tapToggle.disabled = tapCount === 0;
    document.getElementById('timeline-tap-toggle-wrap').classList.toggle('is-disabled', tapCount === 0);
    applyTimelineTapFilter();

    // 보상 지급 API만 보기 토글 (리포트를 열 때마다 꺼진 상태로 시작)
    const rewardToggle = document.getElementById('timeline-reward-toggle');
    if (rewardToggle) {
        const rewardCount = timelineEl.querySelectorAll('.tl-row-reward').length;
        document.getElementById('timeline-reward-count').textContent = rewardCount;
        rewardToggle.checked = false;
        rewardToggle.disabled = rewardCount === 0;
        document.getElementById('timeline-reward-toggle-wrap').classList.toggle('is-disabled', rewardCount === 0);
        applyTimelineRewardFilter();
    }

    openModal('detailModal');
    setDetailLinkParam(log.id);
}

/** 상세 리포트 - 인앱 로그 타임라인의 API 보상(rewards) 전용 뷰 **/
// 서버 응답은 { status, data, rewards: [{ rewardId, code, value, translation: { translationKey, variables } }], maintenance } 형태.
// 최상위 rewards[] = 이 호출로 서버가 실제 지급한 보상, data 안의 보상 객체 = 조회성 정보(미션 보상 등).
let rewardLookup = null; // { rewards: { [rewardId]: row }, translations: { [key]: value } }
let rewardLookupPromise = null;

function buildRewardLookup(rewardMd, translationMd) {
    const rewards = {};
    const translations = {};
    (rewardMd?.rewards ?? []).forEach(r => { rewards[r.rewardId] = r; });
    (translationMd?.translations ?? []).forEach(t => { translations[t.translationKey] = t.value; });
    return { rewards, translations };
}

/** 보상 타입/문구 매칭용 마스터 데이터 준비. 실패해도 null만 돌려주고 throw하지 않는다. */
async function ensureRewardLookup() {
    // 마스터 데이터 탭에서 받아둔 최신 데이터가 있으면 정적 파일보다 우선
    const cached = (masterDataCache.ko || Object.values(masterDataCache)[0])?.masterData;
    if (cached?.rewardMasterData) {
        rewardLookup = buildRewardLookup(cached.rewardMasterData, cached.translationMasterData);
        return rewardLookup;
    }
    if (rewardLookup) return rewardLookup;
    rewardLookupPromise ||= (async () => {
        try {
            const fetchJson = async (path) => { const r = await fetch(path); return r.ok ? r.json() : null; };
            const [reward, translation] = await Promise.all([
                fetchJson('MasterData/RewardMasterData.json'),
                fetchJson('MasterData/ko/TranslationMasterData.json'),
            ]);
            if (reward) rewardLookup = buildRewardLookup(reward, translation);
        } catch (e) {
            console.warn('보상 마스터 데이터 로드 실패', e);
        }
        if (!rewardLookup) rewardLookupPromise = null; // 다음에 다시 시도
        return rewardLookup;
    })();
    return rewardLookupPromise;
}

/** { translationKey, variables: [문자열 | 중첩 translation] } 을 번역 문구로 풀어낸다. 못 풀면 '' */
function resolveTranslationText(t, map) {
    if (t == null) return '';
    if (typeof t !== 'object') return String(t);
    const tpl = map?.[t.translationKey];
    if (tpl == null) return '';
    const vars = (t.variables || []).map(v => resolveTranslationText(v, map));
    return tpl.replace(/\{(\d+)\}/g, (m, i) => vars[i] ?? m).replace(/\\n|\n/g, ' ');
}

const isRewardObject = o => !!o && typeof o === 'object' && !Array.isArray(o) && 'rewardId' in o && 'code' in o;

/** API 응답 본문에서 보상을 추출. granted: 최상위 rewards[], info: data 안에 들어있는 보상 객체 */
function extractApiRewards(resText) {
    const result = { granted: [], info: [], truncated: false };
    let json = null;
    try { json = JSON.parse(resText.trim()); } catch (e) { /* 긴 응답은 앱에서 잘려서 올 수 있음 */ }

    if (!json || typeof json !== 'object') {
        // 잘린 응답: 최상위 rewards[]는 맨 끝이라 유실됨. 남아있는 보상 객체만 건진다
        const re = /\{"rewardId":(\d+),"code":"([^"]*)","value":(null|-?[\d.]+)(?:,"translation":\{"translationKey":(null|"[^"]*"))?/g;
        let m;
        while ((m = re.exec(resText)) !== null) {
            result.info.push({
                path: '',
                reward: {
                    rewardId: Number(m[1]), code: m[2], value: m[3] === 'null' ? null : Number(m[3]),
                    translation: m[4] === undefined ? undefined : { translationKey: m[4] === 'null' ? null : m[4].slice(1, -1), variables: [] },
                },
            });
        }
        result.truncated = result.info.length > 0;
        return result;
    }

    if (Array.isArray(json.rewards)) result.granted = json.rewards.filter(isRewardObject);

    const walk = (node, path) => {
        if (!node || typeof node !== 'object') return;
        if (isRewardObject(node)) { result.info.push({ path, reward: node }); return; }
        if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${path}[${i}]`));
        else Object.keys(node).forEach(k => walk(node[k], `${path}.${k}`));
    };
    walk(json.data, 'data');
    return result;
}

function renderRewardBadge(apiRewards) {
    if (!apiRewards) return '';
    if (apiRewards.granted.length > 0) {
        return `<span class="reward-badge" title="이 호출로 서버가 지급한 보상 ${apiRewards.granted.length}건"><i class="fas fa-gift"></i>보상 ${apiRewards.granted.length}</span>`;
    }
    if (apiRewards.info.length > 0) {
        return `<span class="reward-badge reward-badge-info" title="응답 data에 포함된 보상 정보 ${apiRewards.info.length}건 (지급 아님)"><i class="fas fa-gift"></i>보상 정보 ${apiRewards.info.length}</span>`;
    }
    return '';
}

const REWARD_TYPE_ICONS = {
    DIAMOND: 'fa-gem', ITEM: 'fa-shirt', TITLE: 'fa-award', CHARACTER: 'fa-user', SHIELD: 'fa-shield-halved', NOTHING: 'fa-ban',
};

function renderRewardTable(entries, lookup, showPath) {
    const flag = (text, cls) => `<span class="reward-flag ${cls}">${escapeHtml(text)}</span>`;
    const rows = entries.map(({ path, reward }) => {
        const master = lookup?.rewards?.[reward.rewardId];
        const tKey = reward.translation?.translationKey;
        const text = lookup ? resolveTranslationText(reward.translation, lookup.translations) : '';
        const hasValue = reward.value !== null && reward.value !== undefined;

        const flags = [];
        if (reward.translation && !tKey) flags.push(flag('translationKey 없음', 'is-error'));
        if (lookup) {
            if (!master) flags.push(flag('마스터 미확인', 'is-muted'));
            else if (master.code !== reward.code) flags.push(flag(`code 불일치 (마스터: ${master.code})`, 'is-error'));
            if (master?.type === 'DIAMOND' && !reward.value) flags.push(flag('수량 없음', 'is-warn'));
            if (tKey && !(tKey in lookup.translations)) flags.push(flag('번역 미확인', 'is-muted'));
        }

        const typeCell = master
            ? `<i class="fas ${REWARD_TYPE_ICONS[master.type] || 'fa-gift'} mr-1 opacity-60"></i>${escapeHtml(master.type)}`
            : '<span class="text-slate-300">-</span>';
        const textCell = text
            ? escapeHtml(text)
            : (tKey ? `<span class="font-mono text-[10px] text-slate-400">${escapeHtml(tKey)}</span>` : '<span class="text-slate-300">-</span>');

        return `<tr>
            ${showPath ? `<td class="font-mono text-[10px] text-slate-400">${escapeHtml(path || '-')}</td>` : ''}
            <td class="font-mono">${escapeHtml(reward.rewardId)}</td>
            <td class="font-mono font-bold">${escapeHtml(reward.code)}</td>
            <td>${typeCell}</td>
            <td class="reward-value">${hasValue ? escapeHtml(master?.type === 'DIAMOND' ? Number(reward.value).toLocaleString() : reward.value) :'<span class="text-slate-300 font-normal">null</span>'}</td>
            <td>${textCell}</td>
            <td>${flags.join(' ')}</td>
        </tr>`;
    }).join('');

    return `<div class="reward-table-wrap"><table class="reward-table">
        <thead><tr>${showPath ? '<th>위치</th>' : ''}<th>rewardId</th><th>code</th><th>타입</th><th>value</th><th>표시 문구</th><th>확인</th></tr></thead>
        <tbody>${rows}</tbody>
    </table></div>`;
}

function renderRewardPanel(apiRewards, lookup) {
    if (!apiRewards || (apiRewards.granted.length === 0 && apiRewards.info.length === 0)) return '';
    const lookupNote = lookup ? '' : ' · 마스터 데이터를 불러오지 못해 타입/문구는 생략';
    let html = '';

    if (apiRewards.granted.length > 0) {
        // 재화(DIAMOND) 보상은 합계를 같이 보여줘서 화면에 찍힌 수량과 바로 비교할 수 있게 한다
        const diamondSum = lookup
            ? apiRewards.granted.reduce((sum, r) => sum + (lookup.rewards[r.rewardId]?.type === 'DIAMOND' ? (Number(r.value) || 0) : 0), 0)
            : 0;
        html += `<div class="reward-panel">
            <div class="reward-panel-head">
                <span><i class="fas fa-gift mr-1"></i>서버 지급 보상 ${apiRewards.granted.length}건</span>
                ${diamondSum > 0 ? `<span class="reward-sum"><i class="fas fa-gem mr-1"></i>DIAMOND 합계 +${diamondSum.toLocaleString()}</span>` : ''}
            </div>
            ${renderRewardTable(apiRewards.granted.map(reward => ({ path: '', reward })), lookup, false)}
            <div class="reward-panel-note">응답 최상위 <code>rewards[]</code> 기준${lookupNote}. 이 값이 기대와 다르면 서버, 값은 맞는데 화면 표시가 다르면 클라이언트를 확인하세요.</div>
        </div>`;
    }

    if (apiRewards.info.length > 0) {
        html += `<div class="reward-panel reward-panel-info">
            <div class="reward-panel-head">
                <span><i class="fas fa-gift mr-1"></i>보상 정보 ${apiRewards.info.length}건 <span class="font-medium normal-case">(조회 데이터 · 지급 아님)</span></span>
            </div>
            ${renderRewardTable(apiRewards.info, lookup, true)}
            <div class="reward-panel-note">${apiRewards.truncated
                ? '응답이 잘려서 저장되어 본문에 남아있는 보상 객체만 표시합니다. 최상위 <code>rewards[]</code>(지급 내역)는 확인할 수 없습니다.'
                : `응답 <code>data</code> 안에 들어있는 보상 객체${lookupNote}.`}</div>
        </div>`;
    }
    return html;
}

function applyTimelineRewardFilter() {
    const toggle = document.getElementById('timeline-reward-toggle');
    if (!toggle) return;
    document.getElementById('modal-timeline').classList.toggle('only-reward', toggle.checked);
}

/** 상세 리포트 - 인앱 로그 타임라인의 TAP(입력) 로그 표시 토글 **/
const TIMELINE_TAP_PREF_KEY = 'timeline_show_tap';

function getTimelineTapPref() {
    try { return localStorage.getItem(TIMELINE_TAP_PREF_KEY) !== '0'; } catch (e) { return true; }
}

function setTimelineTapVisible(show) {
    try { localStorage.setItem(TIMELINE_TAP_PREF_KEY, show ? '1' : '0'); } catch (e) { /* 저장 불가 시 이번 화면에만 적용 */ }
    applyTimelineTapFilter();
}

function applyTimelineTapFilter() {
    const timelineEl = document.getElementById('modal-timeline');
    const show = document.getElementById('timeline-tap-toggle').checked;
    timelineEl.classList.toggle('hide-tap', !show);

    const emptyEl = document.getElementById('timeline-tap-empty');
    if (emptyEl) {
        const hasOtherLogs = !!timelineEl.querySelector('.tl-row:not(.tl-row-tap)');
        emptyEl.classList.toggle('hidden', show || hasOtherLogs);
    }
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function parseJsonField(value) {
    if (typeof value !== 'string') return value || null;
    try { return JSON.parse(value); } catch (e) { return null; }
}

const STAGE_CONTENT_TYPE_LABELS = {
    DailyStudy: '오늘의 학습', Challenge: '도전', FreeStudy: '자유 학습', MathWorld: '수학 월드',
    ReviewNote: '오답 노트', AITestRecommended: 'AI 추천', DailyStudyReview: '오늘의 학습 복습',
    Lesson: '수업', Homework: '숙제', WebGLPreview: '웹 미리보기', PerfectChallenge: '백점 도전'
};

// 앱이 검수 시점에 보낸 콘텐츠 정보(content_context) 표시. stage 외 키는 각 씬이 등록한 값이라 JSON 그대로 보여준다
function renderContentContext(log) {
    const section = document.getElementById('modal-context-section');
    const container = document.getElementById('modal-context-info');
    const context = parseJsonField(log.content_context);
    if (!context || Object.keys(context).length === 0) {
        section.classList.add('hidden');
        return;
    }

    const chip = (icon, text, cls = 'bg-slate-50 text-slate-600 border-slate-200') =>
        `<span class="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${cls}"><i class="fas ${icon} text-[10px] opacity-60"></i>${escapeHtml(text)}</span>`;

    let html = '';
    const stage = context.stage;
    if (stage) {
        const typeLabel = STAGE_CONTENT_TYPE_LABELS[stage.content_type] || stage.content_type;
        const chapterPath = [stage.level ? `${stage.level}단계` : '', stage.supreme_chapter, stage.chapter, stage.stage_name]
            .filter(Boolean).join(' › ');
        const progress = stage.problem_count
            ? `${stage.solve_cnt ?? 0}/${stage.problem_count}문제 풀이 · 정답 ${stage.right_cnt ?? 0} · 오답 ${stage.wrong_cnt ?? 0}`
            : '';
        html += `<div class="flex flex-wrap gap-2">
            <button onclick="openStageInfoModal(${Number(stage.stage_id)})" class="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100 transition"><i class="fas fa-layer-group text-[10px] opacity-60"></i>stageId: ${escapeHtml(stage.stage_id)}</button>
            ${typeLabel ? chip('fa-tag', typeLabel, 'bg-indigo-50 text-indigo-700 border-indigo-200') : ''}
            ${stage.code ? chip('fa-barcode', stage.code) : ''}
            ${progress ? chip('fa-list-check', progress) : ''}
            ${stage.level_test_id ? chip('fa-clipboard-check', `레벨테스트 ${stage.level_test_id}`) : ''}
            ${stage.country ? chip('fa-globe', stage.country) : ''}
        </div>`;
        if (chapterPath) {
            html += `<div class="text-[12px] text-slate-600 font-medium">${escapeHtml(chapterPath)}</div>`;
        }
    }

    Object.entries(context).filter(([key]) => key !== 'stage').forEach(([key, value]) => {
        html += `<div class="text-[11px]"><span class="font-black text-slate-500 mr-2">${escapeHtml(key)}</span><code class="text-slate-600 break-all">${escapeHtml(typeof value === 'object' ? JSON.stringify(value) : value)}</code></div>`;
    });

    container.innerHTML = html;
    section.classList.remove('hidden');
}

// 전송 직전 최근 탭 시점에 찍어둔 축소 화면들 (screen_history)
function renderScreenHistory(log) {
    const section = document.getElementById('modal-screen-history-section');
    const container = document.getElementById('modal-screen-history');
    const history = parseJsonField(log.screen_history);
    if (!Array.isArray(history) || history.length === 0) {
        section.classList.add('hidden');
        return;
    }

    container.innerHTML = history.map(entry => {
        const time = entry.time ? new Date(entry.time).toLocaleTimeString('ko-KR', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
        return `<a href="${escapeHtml(entry.url)}" target="_blank" rel="noopener" class="block bg-slate-100 rounded-lg border border-slate-200 overflow-hidden hover:opacity-90 transition">
            <img src="${escapeHtml(entry.url)}" alt="화면 기록" class="w-full" loading="lazy">
            <div class="px-2 py-1.5 text-[10px] text-slate-600 flex justify-between gap-2">
                <span class="font-bold truncate" title="${escapeHtml(entry.label)}"><i class="fas fa-hand-pointer mr-1 text-amber-500"></i>${escapeHtml(entry.label)}</span>
                <span class="font-mono text-slate-400 whitespace-nowrap">${time}</span>
            </div>
        </a>`;
    }).join('');
    section.classList.remove('hidden');
}

function openAddImageFromModal() {
    const logId = document.getElementById('modal-image').dataset.logId;
    if (logId) {
        closeModal('detailModal');
        openAddEditImageModal(logId, null);
    }
}

function openImageViewerFromModal() {
    const modalImage = document.getElementById('modal-image');
    const logId = modalImage.dataset.logId;
    if (logId) {
        closeModal('detailModal');
        openImageViewerModal(logId);
    }
}

async function directUpdateStateFromModal(id, s) {
    const { error } = await supabaseClient.from('qa_logs').update({ state: s }).eq('id', id);
    if (error) {
        alert('실패: ' + error.message);
    } else {
        showToast(`[${s}] 상태로 변경되었습니다.`);
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('detailModal');
        await setSummaryState([id], s); // 요약 데이터에 변경분만 반영
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

function toggleLogDetail(index) {
    const extra = document.getElementById(`extra-${index}`);
    const icon = document.getElementById(`icon-${index}`);
    const isHidden = extra.classList.contains('hidden');
    extra.classList.toggle('hidden');
    icon.style.transform = isHidden ? 'rotate(180deg)' : 'rotate(0deg)';
}

async function openEditDescModal(logId) {
    const log = await findLogById(logId); if (!log) return;
    resetEditDupState();
    document.getElementById('edit-desc-log-id').value = logId;
    document.getElementById('edit-desc-text').value = log.user_description || '';
    openModal('editDescModal');
}

// 검수 내용 수정 — 앱에서 '.' 처럼 일단 보내고 여기서 내용을 채우는 경우가 많아서, 저장 전에 AI 중복 확인을 한다.
// 같은 문제 검수가 있으면 목록을 보여주고 검수자가 고른다:
//   [이거랑 같아요]        → 이 검수는 지우고(is_delete) 고른 검수에 "같은 문제를 본 사람"으로 기록 (앱과 같은 qa_same_reports)
//   [다른 문제예요 · 저장] → 그대로 저장하고 판정을 ai_dup_check 에 남긴다
let editDup = null; // { text, matches, model } — 확인한 글과 결과. 글을 고치면 버린다

function resetEditDupState() {
    editDup = null;
    document.getElementById('edit-dup-area').classList.add('hidden');
    document.getElementById('edit-dup-list').innerHTML = '';
    document.getElementById('edit-desc-submit-btn').innerText = '수정 완료';
}

function onEditDescChanged() {
    if (editDup && document.getElementById('edit-desc-text').value.trim() !== editDup.text) resetEditDupState();
}

async function submitEditDesc() {
    const id = document.getElementById('edit-desc-log-id').value; const desc = document.getElementById('edit-desc-text').value.trim();
    if (!desc) return alert('내용을 입력해주세요.');
    const log = await findLogById(id);
    const btn = document.getElementById('edit-desc-submit-btn');
    const update = { user_description: desc };

    let knownSent = null; // 오해 안내를 보고도 저장하면 저장 후 qa_known_hits 에 sent
    if (editDup && editDup.text === desc) {
        // 결과를 보고 '다른 문제'로 저장 (확인 실패 후 다시 누른 거면 판정 기록 없이)
        if (!editDup.failed) {
            update.ai_dup_check = buildAiDupRecord(editDup);
            knownSent = editDup.known || null;
        }
    } else if (log && desc !== (log.user_description || '').trim() && isDupCheckable(desc)) {
        btn.innerText = 'AI 중복 확인 중...'; btn.disabled = true;
        const result = await requestAiDupCheck({
            description: desc,
            scene: log.current_scene, popup: log.current_popup, imageUrl: log.image_url,
            deviceInfo: log.device_info, createdAt: log.created_at, excludeId: id,
            category: log.category, subcategory: log.subcategory,
        });
        btn.disabled = false;
        if (!result) {
            // 확인 실패를 '중복 없음'처럼 넘기지 않는다 — 알리고, 한 번 더 누르면 확인 없이 저장
            editDup = { text: desc, failed: true, matches: [] };
            document.getElementById('edit-dup-title').innerText = 'AI 확인을 하지 못했어요';
            document.getElementById('edit-dup-list').innerHTML = `<p class="text-xs text-amber-600 leading-relaxed">${DUP_FAILED_TEXT}</p>`;
            document.getElementById('edit-dup-area').classList.remove('hidden');
            btn.innerText = '확인 없이 저장';
            return;
        }
        if (result.matches.length > 0 || result.known) {
            editDup = { text: desc, ...result };
            document.getElementById('edit-dup-title').innerText = result.known ? DUP_KNOWN_TITLE : '같은 문제 검수가 이미 있어요';
            renderDupMatches('edit-dup-list', result.matches, (m) => mergeIntoExisting(log, m),
                result.known, (k) => resolveEditByKnown(log, k));
            document.getElementById('edit-dup-area').classList.remove('hidden');
            btn.innerText = dupSendLabel(editDup, '저장');
            return;
        }
    }

    btn.innerText = '저장중...'; btn.disabled = true;
    let { error } = await supabaseClient.from('qa_logs').update(update).eq('id', id);
    if (error && update.ai_dup_check && /ai_dup_check/.test(error.message)) {
        delete update.ai_dup_check; // 열이 없는 DB 대비
        ({ error } = await supabaseClient.from('qa_logs').update(update).eq('id', id));
    }
    btn.innerText = '수정 완료'; btn.disabled = false;
    if (error) {
        alert('실패: ' + error.message);
    } else {
        if (knownSent && log) recordKnownHit(knownSent, 'sent', {
            qaLogId: id, author: log.user_name, desc, imageUrl: log.image_url,
            scene: log.current_scene, popup: log.current_popup, deviceInfo: log.device_info,
        });
        showToast('수정되었습니다.');
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('editDescModal');
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

// 수정 중인 검수가 오해 안내로 해결됨: 안내를 본 기록을 남기고 이 검수는 지운다 (앱에서 '.' 로 먼저 보낸 검수)
async function resolveEditByKnown(log, known) {
    if (!log) return;
    if (!confirm('안내를 보고 해결한 것으로 기록하고, 이 검수는 지울까요?')) return;
    const desc = document.getElementById('edit-desc-text').value.trim();
    await recordKnownHit(known, 'resolved', {
        qaLogId: log.id, author: log.user_name, desc, imageUrl: log.image_url,
        scene: log.current_scene, popup: log.current_popup, deviceInfo: log.device_info,
    });
    const { error } = await supabaseClient.from('qa_logs').update({ is_delete: true, user_description: desc }).eq('id', log.id);
    if (error) return alert('기록했지만 이 검수를 지우지 못했어요: ' + error.message);
    showToast('안내로 해결한 것으로 기록하고 이 검수는 지웠어요.');
    await invalidateLogsCache();
    closeModal('editDescModal');
    const removed = log.id;
    await applySummaryChange(logs => logs.filter(l => l.id !== removed));
    await fetchLogsCount(true);
    await fetchLogs(true);
}

// 수정 중인 검수를 이미 있는 검수에 합친다: 같은 문제를 본 사람으로 기록하고 이 검수는 지운다
async function mergeIntoExisting(log, match, descOverride) {
    if (!log) return;
    if (!confirm(`이 검수는 지우고, 고른 검수(${match.user_name || '-'})에 '같은 문제를 본 사람'으로 기록할까요?`)) return;
    const desc = descOverride ?? document.getElementById('edit-desc-text').value.trim();
    const { error } = await supabaseClient.from('qa_same_reports').insert([{
        qa_log_id: match.id, user_name: log.user_name, profile_id: log.profile_id || null,
        user_description: desc, image_url: log.image_url || null, device_info: log.device_info || null, ai_reason: match.reason,
    }]);
    if (error) return alert('기록 실패: ' + error.message);
    const { error: delError } = await supabaseClient.from('qa_logs').update({ is_delete: true, user_description: desc }).eq('id', log.id);
    if (delError) return alert('같은 문제로 기록했지만 이 검수를 지우지 못했어요: ' + delError.message);
    showToast('같은 문제로 기록하고 이 검수는 지웠어요.');
    await invalidateLogsCache();
    closeModal('editDescModal');
    closeModal('dupLinksModal');
    dupLinksLoadedAt = 0; // 합친 검수의 연결을 지우게 다시 받는다
    const removed = log.id;
    await applySummaryChange(logs => logs.filter(l => l.id !== removed));
    await fetchLogsCount(true);
    await fetchLogs(true);
}

async function directUpdateState(id, s) {
    const { error } = await supabaseClient.from('qa_logs').update({ state: s }).eq('id', id);
    if (error) { 
        alert('실패: ' + error.message); 
    } else { 
        showToast(`[${s}] 상태로 변경되었습니다.`);
        await invalidateLogsCache(); // 캐시 무효화
        await setSummaryState([id], s); // 요약 데이터에 변경분만 반영
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

async function openReRequestModal(logId) {
    const log = await findLogById(logId);
    if (!log) return;
    document.getElementById('request-log-id').value = logId; document.getElementById('request-text').value = ''; 
    document.getElementById('request-existing-desc').innerText = log.user_description || '-'; document.getElementById('request-existing-comment').innerText = log.developer_comment || '-';
    openModal('requestModal');
}

async function submitReRequest() {
    const id = document.getElementById('request-log-id').value; const t = document.getElementById('request-text').value.trim();
    if (!t) return alert('내용을 입력해주세요.');
    const log = await findLogById(id);
    if (!log) return alert('로그를 찾을 수 없습니다.');
    const { error } = await supabaseClient.from('qa_logs').update({ state: '수정 필요', fixed_bundle_android: null, fixed_bundle_ios: null, user_description: `${log.user_description || ''}\n\n[재수정 요청] ${t}` }).eq('id', id);
    if (error) { 
        alert('실패: ' + error.message); 
    } else { 
        showToast('재수정 요청이 완료되었습니다.'); 
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('requestModal');
        await setSummaryState([id], '수정 필요'); // 요약 데이터에 변경분만 반영
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

function toggleAllChecks(source) {
    document.querySelectorAll('.row-check').forEach(cb => cb.checked = source.checked);
    ['checkAll', 'mobileCheckAll'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.checked = source.checked;
    });
}

// PC 테이블과 모바일 카드에 같은 항목의 체크박스가 하나씩 있으므로 서로 동기화
document.addEventListener('change', (e) => {
    if (!e.target.classList || !e.target.classList.contains('row-check')) return;
    document.querySelectorAll(`.row-check[value="${e.target.value}"]`).forEach(cb => cb.checked = e.target.checked);
});

// 선택된 로그 ID (PC/모바일 중복 제거)
function getSelectedLogIds() {
    return [...new Set(Array.from(document.querySelectorAll('.row-check:checked')).map(cb => cb.value))];
}

function confirmDeleteSelected() {
    const ids = getSelectedLogIds();
    if (ids.length === 0) return alert('선택해주세요.');
    document.getElementById('delete-count').innerText = ids.length; openModal('deleteModal');
}

async function executeDelete() {
    const ids = getSelectedLogIds();
    const { error } = await supabaseClient.from('qa_logs').update({ is_delete: true }).in('id', ids);
    if (error) { 
        alert('실패: ' + error.message); 
    } else { 
        showToast('삭제되었습니다.'); 
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('deleteModal');
        const deleted = new Set(ids);
        await applySummaryChange(logs => logs.filter(l => !deleted.has(l.id))); // 삭제분만 요약 데이터에서 제거
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

/** 이미지 처리 관련 함수 **/
function resizeImage(file, maxSize) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                let w = img.width, h = img.height;
                if (w > maxSize || h > maxSize) {
                    if (w > h) { h = Math.round((h * maxSize) / w); w = maxSize; } 
                    else { w = Math.round((w * maxSize) / h); h = maxSize; }
                }
                const cvs = document.createElement('canvas'); 
                cvs.width = w; cvs.height = h;
                cvs.getContext('2d').drawImage(img, 0, 0, w, h);
                cvs.toBlob((blob) => resolve(blob), 'image/webp', 0.8);
            };
            img.onerror = reject; img.src = e.target.result;
        };
        r.onerror = reject; r.readAsDataURL(file);
    });
}

function previewSelectedImage(input) {
    const container = document.getElementById('aei-preview-container');
    const previewImg = document.getElementById('aei-preview-img');
    if (input.files && input.files[0]) {
        const reader = new FileReader();
        reader.onload = (e) => { previewImg.src = e.target.result; container.classList.remove('hidden'); }
        reader.readAsDataURL(input.files[0]);
    } else { container.classList.add('hidden'); }
}

async function uploadImageProcess(file) {
    const resizedBlob = await resizeImage(file, 1000);
    const fileName = `qa_${Date.now()}_${Math.random().toString(36).substring(7)}.webp`;
    const { error: ulError } = await supabaseClient.storage.from('capture').upload(fileName, resizedBlob, { contentType: 'image/webp' });
    if (ulError) throw ulError;
    const { data } = supabaseClient.storage.from('capture').getPublicUrl(fileName);
    return data.publicUrl;
}

// ---------------- AI 중복 확인 (qa-dup-check, 앱 검수 보내기와 같은 함수) ----------------
// 웹에서 새로 쓰는 검수와, 앱에서 '.' 처럼 대충 보낸 뒤 여기서 내용을 채우는 검수도 저장 전에 확인한다.
// AI 는 후보만 보여주고 같은지 다른지는 검수자가 고른다. 확인이 실패하거나 늦으면(15초) 그렇다고 알리고,
// 한 번 더 누르면 확인 없이 저장한다 (실패를 '중복 없음'으로 보이면 안 된다 — 함수 재배포 전에 헷갈린 적 있음).
const AI_DUP_CHECK_URL = `${SUPABASE_URL}/functions/v1/qa-dup-check`;
const AI_DUP_TIMEOUT_MS = 15000;
const DUP_FAILED_TEXT = '같은 문제 검수가 있는지 확인하지 못했어요 (AI 서버 오류·시간 초과). 그래도 올리려면 버튼을 한 번 더 눌러 주세요.';

// "테스트"·"." 처럼 문제를 말하지 않는 글은 비교할 거리가 없다 (앱 IsDupCheckable·서버 isMeaningful 과 같은 기준)
const DUP_PLACEHOLDER = /^(테스트|테스트입니다|테스트용|test|testing|ㅌㅅㅌ|확인|확인용|임시|asdf)\d*$/i;
function isDupCheckable(text) {
    const body = (text || '').replace(/^\(stageId:[^)]*\)\s*/, '');
    const all = [...body].filter(c => /[\p{L}\p{N}]/u.test(c));
    if (DUP_PLACEHOLDER.test(all.join(''))) return false;
    const letters = all.filter(c => !/[ㄱ-ㆎ]/.test(c));
    return letters.length >= 3 && new Set(letters).size >= 2;
}

// 그 시각이 속한 검수 회차 (비교 범위·버전)
async function fetchRoundAt(iso) {
    const { data } = await supabaseClient
        .from('qa_information')
        .select('version,start_at')
        .lte('start_at', iso)
        .order('start_at', { ascending: false })
        .limit(1);
    return data && data[0] ? data[0] : null;
}

// 같은 문제 검수 찾기. 실패하면 null (확인 없이 저장하게)
// deviceInfo 가 있으면(앱에서 보낸 검수) 같은 빌드끼리, 없으면(웹 작성) 회차 버전으로 비교한다
async function requestAiDupCheck({ description, scene, popup, imageUrl, deviceInfo, createdAt, excludeId, category, subcategory }) {
    if (!scene && !popup) return null;
    try {
        const round = await fetchRoundAt(createdAt || new Date().toISOString());
        const body = {
            description, scene: scene || '', popup: popup || '', image_url: imageUrl || undefined,
            bundle_code: deviceInfo?.bundle_code || '', app_version: deviceInfo?.app_version || round?.version || '',
            platform: deviceInfo?.platform, language: deviceInfo?.language,
            round_start_at: round?.start_at, exclude_id: excludeId,
            // 앱에서 고른 검수 종류. 같은 종류 검수를 후보 앞쪽에 둔다 (없으면 순서에 영향 없음)
            category: category || undefined, subcategory: subcategory || undefined,
        };
        if (!body.bundle_code && !body.app_version) return null;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), AI_DUP_TIMEOUT_MS);
        try {
            const res = await fetch(AI_DUP_CHECK_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY },
                body: JSON.stringify(body),
                signal: ctrl.signal,
            });
            const data = await res.json().catch(() => null);
            if (!res.ok || !data) { console.warn('[AI 중복 확인] 실패', res.status, data); return null; }
            return {
                matches: Array.isArray(data.matches) ? data.matches : [], model: data.model,
                // 알려진 오해 안내 (qa_known_answers). 함수 재배포 전 응답에는 없다
                known: data.known && data.known.id && data.known.explanation ? data.known : null,
            };
        } finally { clearTimeout(timer); }
    } catch (e) {
        console.warn('[AI 중복 확인] 실패', e);
        return null;
    }
}

// '다른 문제'로 저장할 때 남기는 판정 기록 (앱과 같은 모양 + 어디서 확인했는지)
function buildAiDupRecord(dup) {
    return {
        decision: 'different',
        candidates: dup.matches.map(m => ({ id: m.id, reason: m.reason })),
        model: dup.model, checked_at: new Date().toISOString(), source: 'web',
        ...(dup.known ? { known: { id: dup.known.id, title: dup.known.title, reason: dup.known.reason } } : {}),
    };
}

// ---------------- 알려진 오해 안내 (qa_known_answers) ----------------
// 오류가 아닌데 같은 질문이 계속 올라오는 것(예: 결제 화면 상품 이름은 스토어 값)을 [오해 안내]에 적어 두면
// qa-dup-check 가 같은 호출에서 판정해 known 으로 돌려준다. 결과 목록 맨 위에 안내 카드를 보이고 검수자가 고른다:
//   [이 설명으로 해결됐어요] → 검수를 올리지 않고(수정 중이면 이 검수를 지우고) qa_known_hits 에 resolved
//   [그래도 등록/저장]      → 평소처럼 올리고 ai_dup_check.known + qa_known_hits 에 sent
const DUP_KNOWN_TITLE = '오류가 아니라 앱 구조 때문일 수 있어요';

// 결과 버튼 글자: 안내만 있으면 '그래도 …', 같은 검수 후보가 있으면 '다른 문제예요 · …'
function dupSendLabel(dup, verb) {
    if (!dup) return null;
    if (dup.failed) return `확인 없이 ${verb}`;
    return dup.known && dup.matches.length === 0 ? `그래도 ${verb}` : `다른 문제예요 · ${verb}`;
}

function renderKnownCard(box, known, onResolved) {
    const card = document.createElement('div');
    card.className = 'bg-amber-50 p-4 rounded-xl border border-amber-300 shadow-sm';
    card.innerHTML = `
        <div class="flex justify-between items-start mb-2 gap-2">
            <span class="text-sm font-bold text-amber-800"><i class="fas fa-lightbulb mr-1"></i>${escapeHtml(DUP_KNOWN_TITLE)}</span>
            <span class="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-200 text-amber-800 flex-shrink-0">오해 안내</span>
        </div>
        <p class="text-sm font-bold text-slate-700 mb-1">${escapeHtml(known.title || '')}</p>
        <p class="text-base text-slate-800 leading-relaxed whitespace-pre-wrap">${escapeHtml(known.explanation || '')}</p>
        ${known.reason ? `<p class="text-sm text-indigo-600 mt-3 leading-relaxed">AI: ${escapeHtml(known.reason)}</p>` : ''}
        <button type="button" class="mt-3 w-full bg-amber-500 text-white py-2.5 rounded-lg text-base font-bold hover:bg-amber-600 transition">이 설명으로 해결됐어요</button>`;
    card.querySelector('button').onclick = () => onResolved(known);
    box.appendChild(card);
}

// 안내를 본 기록 (몇 번 같은 질문을 막았는지). 실패해도 검수 흐름은 막지 않는다
async function recordKnownHit(known, decision, { qaLogId, author, desc, imageUrl, scene, popup, deviceInfo } = {}) {
    const { error } = await supabaseClient.from('qa_known_hits').insert([{
        known_id: known.id, decision, source: 'web', qa_log_id: qaLogId || null,
        user_name: author || null, user_description: desc || null, image_url: imageUrl || null,
        current_scene: scene || null, current_popup: popup || null, device_info: deviceInfo || null, ai_reason: known.reason || null,
    }]);
    if (error) console.warn('[오해 안내] 기록 실패', error.message);
    return !error;
}

// 결과 카드: 작성자·상태·기존 내용·캡처 미리보기(누르면 크게)·AI 가 같다고 본 이유 + [이거랑 같아요]
// 캡처 주소는 함수 응답(image_url)에 없으면 qa_logs 에서 한 번에 받아 채운다 (함수 재배포 전 응답에는 없음)
function renderDupMatches(containerId, matches, onSame, known = null, onResolved = null) {
    const box = document.getElementById(containerId);
    box.innerHTML = '';
    if (known && onResolved) renderKnownCard(box, known, onResolved); // 안내 카드는 맨 위
    const thumbs = new Map(); // id → 미리보기 칸
    matches.forEach(m => {
        const card = document.createElement('div');
        card.className = 'bg-white p-4 rounded-xl border border-slate-200 shadow-sm';
        const where = [m.current_scene, m.current_popup].filter(Boolean).join(' / ');
        const fixed = m.state === '수정 완료' || m.state === '수정 확인';
        card.innerHTML = `
            <div class="flex justify-between items-start mb-1 gap-2">
                <span class="text-sm font-bold text-slate-600">${escapeHtml(m.user_name || '-')}</span>
                <span class="text-xs font-bold px-2 py-0.5 rounded-full ${fixed ? 'bg-green-100 text-green-700' : 'bg-red-50 text-red-600'}">${escapeHtml(m.state || '-')}</span>
            </div>
            <div class="text-xs text-slate-400 mb-2">${escapeHtml(where)} · ${new Date(m.created_at).toLocaleDateString()}</div>
            <p class="text-base text-slate-800 leading-relaxed whitespace-pre-wrap cursor-pointer hover:text-blue-700" title="자세히 보기">${escapeHtml(m.user_description || '-')}</p>
            <div data-thumb class="hidden mt-3"></div>
            <p class="text-sm text-indigo-600 mt-3 leading-relaxed">AI: ${escapeHtml(m.reason || '')}</p>
            ${fixed ? '<p class="text-sm text-green-700 mt-1">이미 수정됐어요. 다음 검수 빌드에 반영돼요.</p>' : ''}
            <button type="button" class="mt-3 w-full bg-blue-600 text-white py-2.5 rounded-lg text-base font-bold hover:bg-blue-700 transition">이거랑 같아요</button>`;
        card.querySelector('p[title]').onclick = () => openDetailModal(m.id);
        card.querySelector('button').onclick = () => onSame(m);
        thumbs.set(m.id, card.querySelector('[data-thumb]'));
        if (m.image_url) fillDupThumb(thumbs.get(m.id), m.image_url);
        box.appendChild(card);
    });

    const missing = matches.filter(m => !m.image_url).map(m => m.id);
    if (missing.length === 0) return;
    supabaseClient.from('qa_logs').select('id,image_url').in('id', missing).then(({ data }) => {
        (data || []).forEach(row => {
            const slot = thumbs.get(row.id);
            if (slot && row.image_url && slot.isConnected) fillDupThumb(slot, row.image_url);
        });
    });
}

function fillDupThumb(slot, url) {
    slot.innerHTML = `
        <button type="button" class="group relative block w-full bg-slate-100 rounded-lg border border-slate-200 overflow-hidden cursor-zoom-in" title="크게 보기">
            <img src="${escapeHtml(url)}" alt="캡처" loading="lazy" class="w-full h-44 object-contain">
            <span class="absolute bottom-1.5 right-1.5 bg-slate-900/60 text-white text-xs px-2 py-0.5 rounded opacity-80 group-hover:opacity-100"><i class="fas fa-search-plus mr-1"></i>크게 보기</span>
        </button>`;
    slot.querySelector('img').onerror = () => slot.classList.add('hidden');
    slot.querySelector('button').onclick = () => openImagePreview(url);
    slot.classList.remove('hidden');
}

// ---------------- AI 가 같다고 봤는데 '다른 문제'로 올라간 검수 ----------------
// 검수자가 결과 창을 제대로 안 읽고 넘기는 일이 있다 (2026-12-03 d8f85feb ↔ 225ab389).
// ai_dup_check.decision = different 이고 후보가 있는 검수를 모아 양쪽(나중 검수·후보로 꼽힌 먼저 검수) 모두에 배지를 단다.
let dupLinks = new Map();     // id → [{ id: 상대 검수, reason, laterId, earlierId }]
let dupLinksLoadedAt = 0;
let dupLinksLoading = null;
const DUP_LINKS_TTL_MS = 2 * 60 * 1000;

function refreshDupLinksIfStale() {
    if (dupLinksLoading || Date.now() - dupLinksLoadedAt < DUP_LINKS_TTL_MS) return;
    dupLinksLoading = loadDupLinks()
        .then(changed => { if (changed) renderTable(); })
        .catch(e => console.warn('[같은 문제 후보] 불러오기 실패', e))
        .finally(() => { dupLinksLoading = null; });
}

async function loadDupLinks() {
    const { data, error } = await supabaseClient
        .from('qa_logs')
        .select('id,created_at,ai_dup_check')
        .eq('ai_dup_check->>decision', 'different')
        .eq('is_delete', false);
    dupLinksLoadedAt = Date.now();
    if (error) { console.warn('[같은 문제 후보]', error.message); return false; }
    const next = new Map();
    const add = (id, link) => {
        const list = next.get(id) || [];
        if (!list.some(l => l.id === link.id)) list.push(link);
        next.set(id, list);
    };
    (data || []).forEach(row => {
        const cands = (row.ai_dup_check && row.ai_dup_check.candidates) || [];
        cands.forEach(c => {
            if (!c || !c.id || c.id === row.id) return;
            const pair = { laterId: row.id, earlierId: c.id, reason: c.reason || '' };
            add(row.id, { id: c.id, ...pair });
            add(c.id, { id: row.id, ...pair });
        });
    });
    const before = JSON.stringify([...dupLinks.entries()]);
    dupLinks = next;
    return before !== JSON.stringify([...next.entries()]);
}

function getDupLinkBadge(logId) {
    const links = dupLinks.get(logId);
    if (!links || links.length === 0) return '';
    return `<button onclick="openDupLinksModal('${logId}')" class="mt-2 inline-flex items-center gap-1.5 bg-amber-50 text-amber-700 border border-amber-300 px-2.5 py-1 rounded-full text-[11px] font-bold hover:bg-amber-100 transition" title="AI가 같은 문제로 본 검수가 있어요">
        <i class="fas fa-clone text-[10px]"></i>같은 문제 후보 ${links.length}건</button>`;
}

async function openDupLinksModal(logId) {
    const links = dupLinks.get(logId) || [];
    const ids = [logId, ...links.map(l => l.id)];
    const selfBox = document.getElementById('dup-links-self');
    const listBox = document.getElementById('dup-links-list');
    selfBox.innerHTML = '';
    listBox.innerHTML = '<p class="text-sm text-slate-400 text-center py-8"><i class="fas fa-spinner fa-spin mr-1"></i>불러오는 중…</p>';
    openModal('dupLinksModal');

    const { data, error } = await supabaseClient
        .from('qa_logs')
        .select('id,created_at,user_name,state,user_description,current_scene,current_popup,image_url,is_delete,profile_id,device_info')
        .in('id', ids);
    if (error) { listBox.innerHTML = `<p class="text-sm text-red-500">불러오지 못했어요: ${escapeHtml(error.message)}</p>`; return; }
    const byId = new Map((data || []).map(d => [d.id, d]));
    const self = byId.get(logId);
    if (!self) { listBox.innerHTML = '<p class="text-sm text-slate-400">검수를 찾지 못했어요.</p>'; return; }

    selfBox.appendChild(buildDupLinkCard(self, { label: '이 검수' }));
    listBox.innerHTML = '';
    const others = links.map(l => ({ link: l, log: byId.get(l.id) })).filter(o => o.log && !o.log.is_delete);
    if (others.length === 0) {
        listBox.innerHTML = '<p class="text-sm text-slate-400 text-center py-6">연결된 검수가 모두 지워졌어요.</p>';
        return;
    }
    others.forEach(({ link, log }) => {
        const later = link.laterId === self.id ? self : log;
        const earlier = later === self ? log : self;
        listBox.appendChild(buildDupLinkCard(log, {
            label: log.id === link.earlierId ? '먼저 올라온 검수' : '나중에 올라온 검수',
            reason: link.reason,
            onMerge: () => mergeIntoExisting(later, { id: earlier.id, user_name: earlier.user_name, reason: link.reason }, later.user_description || ''),
            mergeLabel: `나중 검수(${later.user_name || '-'})를 먼저 검수에 합치기`,
        }));
    });
}

function buildDupLinkCard(log, { label, reason, onMerge, mergeLabel }) {
    const card = document.createElement('div');
    card.className = 'bg-white p-4 rounded-xl border border-slate-200 shadow-sm';
    const where = [log.current_scene, log.current_popup].filter(Boolean).join(' / ');
    card.innerHTML = `
        <div class="flex justify-between items-start mb-1 gap-2">
            <span class="text-sm font-bold text-slate-700"><span class="text-xs font-bold text-slate-400 mr-2">${escapeHtml(label)}</span>${escapeHtml(log.user_name || '-')}</span>
            ${getStateBadge((log.state || '').trim())}
        </div>
        <div class="text-xs text-slate-400 mb-2">${escapeHtml(where)} · ${formatKST(log.created_at)}</div>
        <p class="text-base text-slate-800 leading-relaxed whitespace-pre-wrap">${escapeHtml(log.user_description || '-')}</p>
        <div data-thumb class="hidden mt-3"></div>
        ${reason ? `<p class="text-sm text-indigo-600 mt-3 leading-relaxed">AI: ${escapeHtml(reason)}</p>` : ''}
        <div class="flex gap-2 mt-3">
            <button type="button" data-detail class="flex-1 bg-slate-100 text-slate-600 py-2 rounded-lg text-sm font-bold hover:bg-slate-200 transition"><i class="fas fa-search-plus mr-1"></i>자세히</button>
            ${onMerge ? `<button type="button" data-merge class="flex-[2] bg-amber-500 text-white py-2 rounded-lg text-sm font-bold hover:bg-amber-600 transition">${escapeHtml(mergeLabel)}</button>` : ''}
        </div>`;
    if (log.image_url) fillDupThumb(card.querySelector('[data-thumb]'), log.image_url);
    card.querySelector('[data-detail]').onclick = () => { closeModal('dupLinksModal'); openDetailModal(log.id); };
    if (onMerge) card.querySelector('[data-merge]').onclick = onMerge;
    return card;
}

// 다른 검수의 캡처를 크게 보기만 (교체 버튼 숨김). 작성·수정 창 위에 뜬다
function openImagePreview(url) {
    document.getElementById('viewer-img').src = url;
    document.getElementById('viewer-edit-btn').classList.add('hidden');
    openModal('imageViewerModal');
}

// ---------------- 신규 검수 작성 ----------------
// [등록하기] → (내용이 비교할 만하면) AI 중복 확인 → 같은 문제가 있으면 오른쪽에 목록:
//   [이거랑 같아요]        → 새 검수 없이 고른 검수에 "같은 문제를 본 사람"으로 기록 (앱과 같은 qa_same_reports)
//   [다른 문제예요 · 등록] → 평소처럼 등록하고 판정을 ai_dup_check 에 남긴다
let writeDup = null;        // { text, location, matches, model } — 확인한 글과 결과. 글·위치를 고치면 버린다
let writeUploaded = null;   // { file, url } — 확인 때 올린 이미지를 등록 때 다시 올리지 않게

const WRITE_DUP_HINT = '<p class="text-sm text-slate-400 italic text-center py-10">등록하면 AI가 같은 문제 검수가 이미 있는지 확인해요.</p>';

function resetWriteDupState() {
    writeDup = null;
    writeUploaded = null;
    document.getElementById('similar-list').innerHTML = WRITE_DUP_HINT;
    document.getElementById('write-submit-btn').innerText = '등록하기';
}

function onWriteDescChanged() {
    if (writeDup && document.getElementById('write-desc').value.trim() !== writeDup.text) {
        writeDup = null;
        document.getElementById('similar-list').innerHTML = WRITE_DUP_HINT;
        document.getElementById('write-submit-btn').innerText = '등록하기';
    }
}

async function uploadWriteImageOnce(file) {
    if (!file) return null;
    if (writeUploaded && writeUploaded.file === file) return writeUploaded.url;
    const url = await uploadImageProcess(file);
    writeUploaded = { file, url };
    return url;
}

async function submitNewLog() {
    const author = document.getElementById('write-author').value;
    const contentInput = document.getElementById('write-scene-input').value;
    const desc = document.getElementById('write-desc').value.trim();
    const imgInput = document.getElementById('write-image');

    // 괄호 안의 코드명 추출
    const codeMatch = contentInput.match(/\(([^)]+)\)/);
    const codeName = codeMatch ? codeMatch[1] : null;

    // [Popup] 표시가 있는지 확인
    const isPopup = contentInput.includes('[Popup]');

    if (!author || !codeName || !desc) {
        showToast('작성자, 올바른 위치 선택, 내용을 확인해주세요.', 'error');
        return;
    }
    localStorage.setItem('last_qa_author', author);

    const btn = document.getElementById('write-submit-btn');
    btn.innerText = '업로드중...'; btn.disabled = true;
    let keepButtonLabel = false;

    try {
        const imageUrl = await uploadWriteImageOnce(imgInput && imgInput.files && imgInput.files[0]);

        // Scene과 Popup 구분하여 저장
        const logData = {
            user_name: author,
            user_description: desc,
            state: '수정 필요',
            is_delete: false,
            image_url: imageUrl
        };

        if (isPopup) {
            logData.current_popup = codeName;
        } else {
            logData.current_scene = codeName;
        }

        let knownSent = null; // 오해 안내를 보고도 등록하면 등록 후 qa_known_hits 에 sent
        if (writeDup && writeDup.text === desc && writeDup.location === codeName) {
            // 결과를 보고 '다른 문제'로 등록 (확인 실패 후 다시 누른 거면 판정 기록 없이)
            if (!writeDup.failed) {
                logData.ai_dup_check = buildAiDupRecord(writeDup);
                knownSent = writeDup.known || null;
            }
        } else if (isDupCheckable(desc)) {
            btn.innerText = 'AI 중복 확인 중...';
            document.getElementById('similar-list').innerHTML = '<p class="text-sm text-indigo-500 text-center py-10"><i class="fas fa-spinner fa-spin mr-1"></i> 같은 문제 검수가 있는지 확인하고 있어요…</p>';
            const result = await requestAiDupCheck({
                description: desc, scene: logData.current_scene, popup: logData.current_popup, imageUrl,
            });
            if (!result) {
                // 확인 실패를 '중복 없음'처럼 넘기지 않는다 — 알리고, 한 번 더 누르면 확인 없이 등록
                writeDup = { text: desc, location: codeName, failed: true, matches: [] };
                document.getElementById('similar-list').innerHTML = `<p class="text-sm text-amber-600 font-bold text-center py-10 leading-relaxed"><i class="fas fa-exclamation-triangle mr-1"></i> AI 확인을 하지 못했어요.<br>${DUP_FAILED_TEXT}</p>`;
                btn.innerText = '확인 없이 등록';
                keepButtonLabel = true;
                return;
            }
            if (result.matches.length > 0 || result.known) {
                writeDup = { text: desc, location: codeName, ...result };
                renderDupMatches('similar-list', result.matches, (m) => recordSameAsExisting(m, author, desc, imageUrl),
                    result.known, (k) => resolveWriteByKnown(k, { author, desc, imageUrl, scene: logData.current_scene, popup: logData.current_popup }));
                btn.innerText = dupSendLabel(writeDup, '등록');
                keepButtonLabel = true;
                return;
            }
            document.getElementById('similar-list').innerHTML = '<p class="text-sm text-green-500 font-bold text-center py-10"><i class="fas fa-check-circle mr-1"></i> 같은 문제 검수가 없어요.</p>';
            writeDup = null;
            btn.innerText = '업로드중...';
        }

        let { data: inserted, error } = await supabaseClient
            .from('qa_logs')
            .insert([logData])
            .select('id,user_name,state,current_scene,current_popup,created_at');
        if (error && logData.ai_dup_check && /ai_dup_check/.test(error.message)) {
            delete logData.ai_dup_check; // 열이 없는 DB 대비
            ({ data: inserted, error } = await supabaseClient
                .from('qa_logs')
                .insert([logData])
                .select('id,user_name,state,current_scene,current_popup,created_at'));
        }

        if (error) throw error;
        if (knownSent) recordKnownHit(knownSent, 'sent', {
            qaLogId: inserted && inserted[0] && inserted[0].id, author, desc, imageUrl,
            scene: logData.current_scene, popup: logData.current_popup,
        });
        showToast('검수 내용이 등록되었습니다.');
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('writeModal');
        await applySummaryChange(logs => [...(inserted || []), ...logs]); // 새 항목만 요약 데이터에 추가
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    } catch (e) {
        showToast('실패: ' + e.message, 'error');
    } finally {
        if (!keepButtonLabel) btn.innerText = dupSendLabel(writeDup, '등록') || '등록하기';
        btn.disabled = false;
    }
}

// 오해 안내로 해결: 새 검수를 만들지 않고 안내를 본 기록만 남긴다
async function resolveWriteByKnown(known, info) {
    await recordKnownHit(known, 'resolved', info);
    showToast('안내를 보고 해결한 것으로 기록했어요. 새 검수는 만들지 않았어요.');
    closeModal('writeModal');
}

// 새 검수 없이 고른 검수에 "같은 문제를 본 사람"으로 기록
async function recordSameAsExisting(match, author, desc, imageUrl) {
    const { error } = await supabaseClient.from('qa_same_reports').insert([{
        qa_log_id: match.id, user_name: author, user_description: desc, image_url: imageUrl || null, ai_reason: match.reason,
    }]);
    if (error) return showToast('기록 실패: ' + error.message, 'error');
    showToast('같은 문제를 본 사람으로 기록했어요. 새 검수는 만들지 않았어요.');
    closeModal('writeModal');
}

async function openImageViewerModal(logId) {
    const log = await findLogById(logId); if (!log || !log.image_url) return;
    document.getElementById('viewer-img').src = log.image_url;
    document.getElementById('viewer-edit-btn').classList.remove('hidden');
    document.getElementById('viewer-edit-btn').onclick = () => { closeModal('imageViewerModal'); openAddEditImageModal(logId, log.image_url); };
    openModal('imageViewerModal');
}

function openAddEditImageModal(logId, oldImageUrl) {
    document.getElementById('aei-log-id').value = logId;
    document.getElementById('aei-old-url').value = oldImageUrl || ''; 
    document.getElementById('aei-image-input').value = ''; 
    const container = document.getElementById('aei-preview-container');
    const previewImg = document.getElementById('aei-preview-img');
    if (oldImageUrl) { previewImg.src = oldImageUrl; container.classList.remove('hidden'); } else { container.classList.add('hidden'); }
    document.getElementById('aei-title').innerText = oldImageUrl ? '이미지 교체' : '이미지 추가';
    document.getElementById('aei-save-btn').innerText = oldImageUrl ? '이미지 교체' : '이미지 저장';
    openModal('addEditImageModal');
}

async function submitUpdateImage() {
    const logId = document.getElementById('aei-log-id').value;
    const oldUrl = document.getElementById('aei-old-url').value;
    const imgInput = document.getElementById('aei-image-input');
    if (!imgInput.files || !imgInput.files[0]) return alert('이미지 파일을 선택해주세요.');
    const btn = document.getElementById('aei-save-btn'); btn.innerText = '저장 중...'; btn.disabled = true;

    try {
        const newImageUrl = await uploadImageProcess(imgInput.files[0]);
        const { error: dbError } = await supabaseClient.from('qa_logs').update({ image_url: newImageUrl, updated_at: new Date().toISOString() }).eq('id', logId);
        if (dbError) throw dbError;
        if (oldUrl) {
            const oldPath = oldUrl.split('/').pop();
            if (oldPath) await supabaseClient.storage.from('capture').remove([oldPath]);
        }
        showToast('이미지가 처리되었습니다.'); 
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('addEditImageModal');
        await fetchLogs(true); // 현재 페이지 갱신
    } catch (e) { alert('작업 실패: ' + e.message); } finally { btn.innerText = '이미지 저장'; btn.disabled = false; }
}

async function openDevProcessModal(logId, fromState = '수정 필요') {
    const log = await findLogById(logId); if (!log) return;
    document.getElementById('dev-process-log-id').value = logId;
    document.getElementById('dev-comment-text').value = log.developer_comment || '';

    // 수정 반영 번들: 서버 수정 완료 처리에는 쓰지 않으므로 숨김
    document.getElementById('dev-fixed-bundle-section').classList.toggle('hidden', fromState === '서버 수정 요청');
    document.getElementById('dev-fixed-bundle-android').value = log.fixed_bundle_android ?? defaultFixedBundle(currentBundleCode, 'qaLastFixedBundleAndroid');
    document.getElementById('dev-fixed-bundle-ios').value = log.fixed_bundle_ios ?? defaultFixedBundle(currentIosBundleCode, 'qaLastFixedBundleIos');

    // 상태에 따라 버튼 동적 표시
    const btnArea = document.getElementById('dev-process-action-btns');
    if (btnArea) {
        if (fromState === '서버 수정 요청') {
            btnArea.innerHTML = `
                <button onclick="submitDevProcess('서버 수정 완료')" class="bg-teal-600 text-white px-4 py-2 rounded-xl font-bold hover:bg-teal-700 transition text-sm shadow-md">서버 수정 완료</button>
            `;
        } else {
            btnArea.innerHTML = `
                <button onclick="submitDevProcess('보류/패스')" class="bg-gray-500 text-white px-4 py-2 rounded-xl font-bold hover:bg-gray-600 transition text-sm">보류/패스</button>
                <button onclick="submitDevProcess('서버 수정 요청')" class="bg-purple-500 text-white px-4 py-2 rounded-xl font-bold hover:bg-purple-600 transition text-sm">서버 수정 요청</button>
                <button onclick="submitDevProcess('수정 완료')" class="bg-blue-600 text-white px-4 py-2 rounded-xl font-bold hover:bg-blue-700 transition text-sm shadow-md shadow-blue-100">수정 완료</button>
            `;
        }
    }

    openModal('devProcessModal');
}

async function submitDevProcess(targetState) {
    const id = document.getElementById('dev-process-log-id').value;
    const comment = document.getElementById('dev-comment-text').value.trim();

    // 코멘트가 비어있으면 상태값을 기본 코멘트로 사용
    const finalComment = comment || targetState;

    // 수정 반영 번들은 수정 완료일 때만 저장
    let fixedAndroid = null, fixedIos = null;
    if (targetState === '수정 완료') {
        fixedAndroid = parseBundleInput('dev-fixed-bundle-android');
        fixedIos = parseBundleInput('dev-fixed-bundle-ios');
        if (fixedAndroid === undefined || fixedIos === undefined) return showToast('수정 반영 번들은 0 이상의 정수로 입력해주세요.', 'error');
        if (fixedAndroid === null && fixedIos === null) return showToast('수정 반영 번들을 하나 이상 입력해주세요.', 'error');
        if (fixedAndroid !== null) localStorage.setItem('qaLastFixedBundleAndroid', fixedAndroid);
        if (fixedIos !== null) localStorage.setItem('qaLastFixedBundleIos', fixedIos);
    }

    const { error } = await supabaseClient.from('qa_logs').update({ state: targetState, developer_comment: finalComment, fixed_bundle_android: fixedAndroid, fixed_bundle_ios: fixedIos, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) { 
        alert('실패: ' + error.message); 
    } else { 
        showToast(`[${targetState}] 처리가 완료되었습니다.`); 
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('devProcessModal');
        await setSummaryState([id], targetState); // 요약 데이터에 변경분만 반영
        await fetchLogsCount(true); // 카운트 갱신
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

async function openDevCommentEditModal(logId) {
    const log = await findLogById(logId); 
    if (!log) return;
    document.getElementById('edit-dev-comment-log-id').value = logId;
    document.getElementById('edit-dev-comment-text').value = log.developer_comment || '';
    document.getElementById('edit-fixed-bundle-android').value = log.fixed_bundle_android ?? '';
    document.getElementById('edit-fixed-bundle-ios').value = log.fixed_bundle_ios ?? '';
    // 수정 반영 번들은 수정 완료 항목에만 해당하므로 그 외(보류/패스)에는 숨김
    const isFixed = (log.state || log.status || '').trim() === '수정 완료';
    document.getElementById('edit-fixed-bundle-section').classList.toggle('hidden', !isFixed);
    openModal('editDevCommentModal');
}

async function submitDevCommentEdit() {
    const id = document.getElementById('edit-dev-comment-log-id').value;
    const comment = document.getElementById('edit-dev-comment-text').value.trim();
    if (!comment) return alert('코멘트를 입력해주세요.');

    const updates = { developer_comment: comment, updated_at: new Date().toISOString() };

    // 번들 영역이 숨겨진 항목(보류/패스)은 번들 값을 건드리지 않는다
    if (!document.getElementById('edit-fixed-bundle-section').classList.contains('hidden')) {
        const fixedAndroid = parseBundleInput('edit-fixed-bundle-android');
        const fixedIos = parseBundleInput('edit-fixed-bundle-ios');
        if (fixedAndroid === undefined || fixedIos === undefined) return showToast('수정 반영 번들은 0 이상의 정수로 입력해주세요.', 'error');
        updates.fixed_bundle_android = fixedAndroid;
        updates.fixed_bundle_ios = fixedIos;
    }

    const btn = document.getElementById('edit-dev-comment-submit-btn');
    btn.innerText = '저장중...';
    btn.disabled = true;

    const { error } = await supabaseClient.from('qa_logs').update(updates).eq('id', id);

    btn.innerText = '수정 완료';
    btn.disabled = false;

    if (error) {
        alert('실패: ' + error.message);
    } else {
        showToast('개발자 코멘트가 수정되었습니다.');
        await invalidateLogsCache(); // 캐시 무효화
        closeModal('editDevCommentModal');
        await fetchLogs(true); // 현재 페이지 갱신
    }
}

/** 검수 계정 관리 함수 **/
function openAddAccountModal() {
    document.getElementById('account-login-id').value = '';
    openModal('addAccountModal');
}

async function submitAddAccount() {
    const loginId = document.getElementById('account-login-id').value.trim();

    if (!loginId) {
        showToast('로그인 ID를 입력해주세요.', 'error');
        return;
    }

    const btn = document.getElementById('account-submit-btn');
    btn.innerText = '등록 중...';
    btn.disabled = true;

    const { error } = await supabaseClient
        .from('qa_accounts')
        .insert([{ login_id: loginId }]);

    btn.innerText = '등록하기';
    btn.disabled = false;

    if (error) {
        // 23505: unique 제약 위반 (login_id 대소문자 무시 중복)
        const msg = error.code === '23505' ? `이미 등록된 계정입니다: ${loginId}` : '등록 실패: ' + error.message;
        showToast(msg, 'error');
    } else {
        showToast('계정이 등록되었습니다.');
        closeModal('addAccountModal');
        fetchAccounts();
    }
}

async function deleteAccount(id) {
    if (!confirm('이 계정을 삭제하시겠습니까?')) return;

    const { error } = await supabaseClient
        .from('qa_accounts')
        .delete()
        .eq('id', id);

    if (error) {
        showToast('삭제 실패: ' + error.message, 'error');
    } else {
        showToast('계정이 삭제되었습니다.');
        fetchAccounts();
    }
}

// 검수 계정 목록 (전체를 한 번 받아 클라이언트에서 검색·페이징)
const ACCOUNT_PAGE_SIZE = 10;
let allAccounts = [];
let accountCurrentPage = 1;

async function fetchAccounts() {
    const tbody = document.getElementById('accountTableBody');
    if (!tbody) return;

    tbody.innerHTML = '<tr><td colspan="4" class="text-center py-8 text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>불러오는 중...</td></tr>';

    const { data, error } = await supabaseClient
        .from('qa_accounts')
        .select('id,created_at,login_id')
        .order('created_at', { ascending: false });

    if (error) {
        allAccounts = [];
        tbody.innerHTML = `<tr><td colspan="4" class="text-center py-8 text-red-500">실패: ${escapeHtml(error.message)}</td></tr>`;
        document.getElementById('account-pagination').innerHTML = '';
        document.getElementById('account-row-count').textContent = '';
        return;
    }

    allAccounts = data || [];
    renderAccounts(); // 검색어·현재 페이지 유지 (추가/삭제 후 재조회 시)
}

// 검색어 입력 시 1페이지부터 다시 표시
function filterAccounts() {
    accountCurrentPage = 1;
    renderAccounts();
}

function changeAccountPage(page) {
    accountCurrentPage = page;
    renderAccounts();
}

function renderAccounts() {
    const tbody = document.getElementById('accountTableBody');
    const countEl = document.getElementById('account-row-count');
    const term = (document.getElementById('account-search')?.value || '').trim().toLowerCase();
    const rows = term
        ? allAccounts.filter(acc => (acc.login_id || '').toLowerCase().includes(term))
        : allAccounts;

    countEl.textContent = term ? `${rows.length}건 / 전체 ${allAccounts.length}건` : `${allAccounts.length}건`;

    const totalPages = Math.max(1, Math.ceil(rows.length / ACCOUNT_PAGE_SIZE));
    accountCurrentPage = Math.min(Math.max(1, accountCurrentPage), totalPages); // 삭제로 마지막 페이지가 사라진 경우 보정
    _buildMdPagination('account-pagination', rows.length, accountCurrentPage, ACCOUNT_PAGE_SIZE, 'changeAccountPage');

    if (rows.length === 0) {
        const msg = term ? `'${escapeHtml(term)}'에 해당하는 계정이 없습니다.` : '등록된 계정이 없습니다.';
        tbody.innerHTML = `<tr><td colspan="4" class="text-center py-8 text-gray-400">${msg}</td></tr>`;
        return;
    }

    const offset = (accountCurrentPage - 1) * ACCOUNT_PAGE_SIZE;
    tbody.innerHTML = rows.slice(offset, offset + ACCOUNT_PAGE_SIZE).map((acc, idx) => `
        <tr class="hover:bg-blue-50/20 transition">
            <td class="px-6 py-4 text-center text-xs text-slate-400 font-mono">${offset + idx + 1}</td>
            <td class="px-6 py-4 font-bold text-slate-700">${escapeHtml(acc.login_id)}</td>
            <td class="px-6 py-4 text-center text-xs text-slate-500">${formatKST(acc.created_at)}</td>
            <td class="px-6 py-4 text-center">
                <button onclick="deleteAccount('${acc.id}')" class="text-red-400 hover:text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 px-3 py-1.5 rounded-lg text-xs font-bold transition">
                    <i class="fas fa-trash-alt mr-1"></i>삭제
                </button>
            </td>
        </tr>
    `).join('');
}

/** 홈 - QA 인원 상태 함수 **/
function openAddQaMemberModal() {
    document.getElementById('qa-member-name').value = '';
    openModal('addQaMemberModal');
}

async function submitAddQaMember() {
    const qaName = document.getElementById('qa-member-name').value.trim();

    if (!qaName) {
        showToast('이름을 입력해주세요.', 'error');
        return;
    }

    const btn = document.getElementById('qa-member-submit-btn');
    btn.innerText = '등록 중...';
    btn.disabled = true;

    const { error } = await supabaseClient
        .from('qa_members')
        .insert([{ qa_name: qaName, on_qa: false }]);

    btn.innerText = '등록하기';
    btn.disabled = false;

    if (error) {
        showToast('등록 실패: ' + error.message, 'error');
    } else {
        showToast('QA 인원이 등록되었습니다.');
        closeModal('addQaMemberModal');
        fetchQaMembers();
    }
}

async function fetchQaMembers() {
    const list = document.getElementById('qaMemberList');
    if (!list) return;

    list.innerHTML = '<p class="col-span-full text-center py-6 text-gray-400 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>불러오는 중...</p>';

    const { data, error } = await supabaseClient
        .from('qa_members')
        .select('id,qa_name,on_qa')
        .order('qa_name', { ascending: true });

    if (error) {
        list.innerHTML = `<p class="col-span-full text-center py-6 text-red-500 text-sm">실패: ${error.message}</p>`;
        return;
    }

    if (!data || data.length === 0) {
        list.innerHTML = '<p class="col-span-full text-center py-6 text-gray-400 text-sm">등록된 인원이 없습니다.</p>';
        return;
    }

    list.innerHTML = data.map(m => `
        <div class="flex items-center justify-between gap-2 p-3 rounded-lg border ${m.on_qa ? 'bg-green-50 border-green-100' : 'bg-gray-50 border-gray-200'}">
            <span class="font-bold text-sm text-slate-700 truncate">${m.qa_name}</span>
            <button onclick="toggleQaMember('${m.id}', ${m.on_qa})" class="shrink-0 px-3 py-1 rounded-full text-xs font-bold transition ${m.on_qa ? 'bg-green-500 text-white hover:bg-green-600' : 'bg-gray-300 text-gray-600 hover:bg-gray-400'}">
                ${m.on_qa ? 'On' : 'Off'}
            </button>
        </div>
    `).join('');
}

async function toggleQaMember(id, currentOn) {
    const nextOn = !currentOn;

    const { error } = await supabaseClient
        .from('qa_members')
        .update({ on_qa: nextOn })
        .eq('id', id);

    if (error) {
        showToast('상태 변경 실패: ' + error.message, 'error');
    } else {
        fetchQaMembers();
    }
}

// 초기 실행
window.onload = async () => {
    // 캐시 매니저 초기화 완료 대기
    if (typeof cacheManagerReady !== 'undefined') {
        await cacheManagerReady;
        console.log('✓ 캐시 매니저 준비 완료');
    }

    showSection('home'); 
    await fetchQAInformation();
    fetchQaVersionRanges();

    // 첫 로드 시 Summary 데이터는 강제로 새로고침 (1000개 제한 문제 방지)
    // URL에 ?refresh 파라미터가 있거나, 로컬스토리지에 마지막 로드 시간이 1시간 이상 지났으면 강제 새로고침
    const urlParams = new URLSearchParams(window.location.search);
    const forceRefresh = urlParams.has('refresh');
    const lastLoadTime = localStorage.getItem('last_summary_load_time');
    const oneHourAgo = Date.now() - (60 * 60 * 1000);
    const shouldForceRefresh = forceRefresh || !lastLoadTime || parseInt(lastLoadTime) < oneHourAgo;

    if (shouldForceRefresh) {
        console.log('🔄 Summary 데이터 강제 갱신 (첫 로드 또는 1시간 경과)');
        await fetchSummaryData(true); // 강제 새로고침
        localStorage.setItem('last_summary_load_time', Date.now().toString());
    } else {
        await fetchSummaryData(); // 캐시 사용
    }

    await fetchLogsCount(); // 총 개수 로드
    await fetchLogs(); // 첫 페이지 로드

    // 항목 링크(?id=)로 들어온 경우 상세 모달 바로 열기
    const sharedLogId = urlParams.get('id');
    if (sharedLogId) openSharedLog(sharedLogId);

    // 로그인 정보 패널 드래그 이동
    initLoginInfoPanelDrag();

    // 마스터 데이터 백그라운드 프리로드 (아바타 아이템 미리보기 등에 활용)
    loadMasterData('ko').catch(e => console.warn('마스터 데이터 프리로드 실패:', e));
    // 국가 마스터 데이터 프리로드 (스테이지 정보 모달 활용)
    loadCountryMasterData('KR').catch(e => console.warn('국가 마스터 데이터 프리로드 실패:', e));
};

function showAvatarItemPreview(event, src, candidatesJson) {
    let preview = document.getElementById('avatar-item-preview');
    if (!preview) {
        preview = document.createElement('div');
        preview.id = 'avatar-item-preview';
        preview.className = 'fixed pointer-events-none bg-white border border-slate-200 rounded-xl shadow-2xl p-2';
        preview.style.zIndex = '2147483647';
        preview.innerHTML = '<img class="w-32 h-32 object-contain" />';
        document.body.appendChild(preview);
    }
    const img = preview.querySelector('img');
    // 전체 후보 배열 사용 (전달된 경우), 없으면 _Icon/_icon 양방향만
    let candidates;
    if (candidatesJson) {
        try { candidates = JSON.parse(candidatesJson.replace(/&quot;/g, '"')); } catch(e) { candidates = null; }
    }
    if (!candidates || !candidates.length) {
        candidates = [src];
        if (src.includes('_Icon.png')) candidates.push(src.replace('_Icon.png', '_icon.png'));
        else if (src.includes('_icon.png')) candidates.push(src.replace('_icon.png', '_Icon.png'));
    }
    img.dataset.c = JSON.stringify(candidates);
    img.dataset.ci = '0';
    img.onerror = function() {
        const ci = +this.dataset.ci + 1;
        const ca = JSON.parse(this.dataset.c);
        this.dataset.ci = ci;
        if (ci < ca.length) this.src = ca[ci];
    };
    img.src = src;
    const rect = event.target.getBoundingClientRect();
    let left = rect.right + 8;
    let top = rect.top;
    if (left + 150 > window.innerWidth) left = rect.left - 150 - 8;
    if (top + 150 > window.innerHeight) top = window.innerHeight - 160;
    preview.style.left = left + 'px';
    preview.style.top = top + 'px';
    preview.classList.remove('hidden');
}

function hideAvatarItemPreview() {
    const p = document.getElementById('avatar-item-preview');
    if (p) p.classList.add('hidden');
}

function toggleLoginInfoPanel() {
    const panel = document.getElementById('modal-login-info-section');
    if (!panel) return;
    panel.classList.toggle('hidden');
}

function initLoginInfoPanelDrag() {
    const panel = document.getElementById('modal-login-info-section');
    const handle = document.getElementById('login-info-drag-handle');
    if (!panel || !handle) return;

    let isDragging = false;
    let startX, startY, startLeft, startTop;

    handle.addEventListener('mousedown', (e) => {
        // transform을 제거하고 실제 좌표로 고정
        const rect = panel.getBoundingClientRect();
        panel.style.left = rect.left + 'px';
        panel.style.top = rect.top + 'px';
        panel.style.transform = 'none';

        isDragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startLeft = rect.left;
        startTop = rect.top;
        e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        let newLeft = startLeft + dx;
        let newTop = startTop + dy;

        // 화면 경계 제한
        const panelW = panel.offsetWidth;
        const panelH = panel.offsetHeight;
        newLeft = Math.max(0, Math.min(window.innerWidth - panelW, newLeft));
        newTop = Math.max(0, Math.min(window.innerHeight - panelH, newTop));

        panel.style.left = newLeft + 'px';
        panel.style.top = newTop + 'px';
    });

    document.addEventListener('mouseup', () => {
        isDragging = false;
    });
}

/** 마스터 데이터 **/
let currentMasterLang = 'ko';
let masterDataCache = {}; // { ko: data, en: data }
let currentMdTab = 'translation';
let mdAllRows = []; // 현재 탭의 전체 행 데이터

let currentMasterMode = 'language'; // 'language' | 'country'
let currentCountryCode = 'KR';
let countryDataCache = {}; // { KR: data, EN: data, JP: data }
let currentCountryTab = '';
let countryMdAllRows = [];

const MD_PAGE_SIZE = 200;
let mdCurrentPage = 1;
let mdFilteredRows = [];
let mdCurrentColumns = [];
let mdInputSortDir = null; // null | 'asc' | 'desc'

let countryMdCurrentPage = 1;
let countryMdFilteredRows = [];
let countryMdCurrentColumns = [];

function toggleMdInputSort() {
    if (mdInputSortDir === null || mdInputSortDir === 'desc') {
        mdInputSortDir = 'asc';
    } else {
        mdInputSortDir = 'desc';
    }
    mdCurrentPage = 1;
    _renderMdTableBody(mdFilteredRows, mdCurrentColumns);
}

function changeMdPage(page) {
    mdCurrentPage = page;
    _renderMdTableBody(mdFilteredRows, mdCurrentColumns);
}

function changeCountryMdPage(page) {
    countryMdCurrentPage = page;
    _renderCountryTableBody(countryMdFilteredRows, countryMdCurrentColumns);
}

function _buildMdPagination(containerId, total, currentPage, pageSize, changeFn) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '';
    if (total <= pageSize) return;
    const totalPages = Math.ceil(total / pageSize);
    const prevDis = currentPage === 1 ? 'opacity-50 cursor-not-allowed' : 'hover:bg-slate-100';
    container.innerHTML += `<button onclick="${changeFn}(${currentPage - 1})" class="px-3 py-1 rounded border border-gray-200 text-slate-600 text-xs font-bold ${prevDis}" ${currentPage === 1 ? 'disabled' : ''}><i class="fas fa-chevron-left"></i></button>`;
    const maxV = 10;
    const group = Math.ceil(currentPage / maxV);
    const startP = (group - 1) * maxV + 1;
    const endP = Math.min(startP + maxV - 1, totalPages);
    if (startP > 1) {
        container.innerHTML += `<button onclick="${changeFn}(1)" class="px-3 py-1 rounded border bg-white text-slate-600 border-gray-200 hover:bg-slate-50 text-xs font-bold transition">1</button>`;
        if (startP > 2) container.innerHTML += `<span class="px-2 py-1 text-slate-400">...</span>`;
    }
    for (let i = startP; i <= endP; i++) {
        const ac = i === currentPage ? 'bg-blue-500 text-white border-blue-500' : 'bg-white text-slate-600 border-gray-200 hover:bg-slate-50';
        container.innerHTML += `<button onclick="${changeFn}(${i})" class="px-3 py-1 rounded border text-xs font-bold transition ${ac}">${i}</button>`;
    }
    if (endP < totalPages) {
        if (endP < totalPages - 1) container.innerHTML += `<span class="px-2 py-1 text-slate-400">...</span>`;
        container.innerHTML += `<button onclick="${changeFn}(${totalPages})" class="px-3 py-1 rounded border bg-white text-slate-600 border-gray-200 hover:bg-slate-50 text-xs font-bold transition">${totalPages}</button>`;
    }
    const nextDis = currentPage === totalPages ? 'opacity-50 cursor-not-allowed' : 'hover:bg-slate-100';
    container.innerHTML += `<button onclick="${changeFn}(${currentPage + 1})" class="px-3 py-1 rounded border border-gray-200 text-slate-600 text-xs font-bold ${nextDis}" ${currentPage === totalPages ? 'disabled' : ''}><i class="fas fa-chevron-right"></i></button>`;
}

const MASTER_API_BASE_DEV  = 'https://dev-v3-api.1promath.com';
const MASTER_API_BASE_PROD = 'https://v3-api.1promath.com';
function getMasterApiBase() {
    return currentServerInfo === 'prod' ? MASTER_API_BASE_PROD : MASTER_API_BASE_DEV;
}

function isLocalEnvironment() {
    return window.location.protocol === 'file:' ||
        window.location.hostname === 'localhost' ||
        window.location.hostname === '127.0.0.1';
}

async function loadMasterData(lang = 'ko', forceRefresh = false) {
    currentMasterLang = lang;

    // 언어 버튼 active 상태
    document.querySelectorAll('.md-lang-btn').forEach(b => b.classList.remove('active'));
    const activeBtn = document.getElementById(`md-lang-${lang}`);
    if (activeBtn) activeBtn.classList.add('active');

    // 캐시 확인
    if (!forceRefresh && masterDataCache[lang]) {
        renderMasterDataUI(masterDataCache[lang]);
        return;
    }

    // 로딩 표시
    document.getElementById('md-loading').classList.remove('hidden');
    document.getElementById('md-content').classList.add('hidden');
    document.getElementById('md-version-bar').classList.add('hidden');

    try {
        let payload;

        if (isLocalEnvironment()) {
            console.log(`[로컬] MasterData 로컬 파일들에서 조립 로드 (lang: ${lang})`);
            const fetchJson = async (path) => {
                const r = await fetch(path);
                if (!r.ok) { console.warn(`[로컬] 파일 없음: ${path}`); return null; }
                return r.json();
            };
            const [translation, stage, avatar, badword, conceptnote, inappproduct, reward, title, video] = await Promise.all([
                fetchJson(`MasterData/${lang}/TranslationMasterData.json`),
                fetchJson(`MasterData/StageMasterData.json`),
                fetchJson(`MasterData/FriendsAvatarMasterData.json`),
                fetchJson(`MasterData/BadWordMasterData.json`),
                fetchJson(`MasterData/ConceptNoteMasterData.json`),
                fetchJson(`MasterData/InAppProductMasterData.json`),
                fetchJson(`MasterData/RewardMasterData.json`),
                fetchJson(`MasterData/TitleMasterData.json`),
                fetchJson(`MasterData/VideoMasterData.json`),
            ]);
            payload = {
                masterData: {
                    translationMasterData: translation,
                    stageMasterData: stage,
                    friendsAvatarMasterData: avatar,
                    badWordMasterData: badword,
                    conceptNoteMasterData: conceptnote,
                    inAppProductMasterData: inappproduct,
                    rewardMasterData: reward,
                    titleMasterData: title,
                    videoMasterData: video,
                },
                appConfig: null
            };
        } else {
            const now = new Date();
            const offsetMin = -now.getTimezoneOffset(); // UTC+9 → 540
            const sign = offsetMin >= 0 ? '+' : '-';
            const absMin = Math.abs(offsetMin);
            const pad2 = n => String(n).padStart(2, '0');
            const offsetStr = offsetMin === 0
                ? '+00:00'
                : `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
            const clientDatetime = `${now.getFullYear()}-${pad2(now.getMonth()+1)}-${pad2(now.getDate())}` +
                `T${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}${offsetStr}`;

            const timezoneIdentifier = Intl.DateTimeFormat().resolvedOptions().timeZone;

            const res = await fetch(`${getMasterApiBase()}/api/v3/app-init/language-codes/${lang}`, {
                headers: {
                    'Client-Datetime': clientDatetime,
                    'Timezone-Identifier': timezoneIdentifier,
                    'App-Version': '3.0.0',
                    'Platform': 'android'
                }
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.message || `HTTP ${res.status}`);
            }

            const json = await res.json();
            payload = { masterData: json.data.masterData, appConfig: json.data.appConfig };
        }

        masterDataCache[lang] = payload;
        renderMasterDataUI(payload);
    } catch (e) {
        document.getElementById('md-loading').classList.add('hidden');
        showToast('마스터 데이터 로드 실패: ' + e.message, 'error');
    }
}

function refreshMasterData() {
    if (currentMasterMode === 'language') {
        loadMasterData(currentMasterLang, true);
    } else {
        loadCountryMasterData(currentCountryCode, true);
    }
}

function switchMasterMode(mode) {
    currentMasterMode = mode;
    const langGroup = document.getElementById('md-lang-btn-group');
    const countryGroup = document.getElementById('md-country-btn-group');
    const langContent = document.getElementById('md-content');
    const countryContent = document.getElementById('md-country-content');
    const versionBar = document.getElementById('md-version-bar');
    const loading = document.getElementById('md-loading');

    document.getElementById('md-mode-language').classList.toggle('active', mode === 'language');
    document.getElementById('md-mode-country').classList.toggle('active', mode === 'country');

    if (mode === 'language') {
        langGroup.classList.remove('hidden');
        countryGroup.classList.add('hidden');
        countryContent.classList.add('hidden');
        loading.classList.add('hidden');
        // 기존 언어 데이터가 캐시에 있으면 바로 표시
        if (masterDataCache[currentMasterLang]) {
            langContent.classList.remove('hidden');
            versionBar.classList.remove('hidden');
        } else {
            langContent.classList.add('hidden');
        }
    } else {
        langGroup.classList.add('hidden');
        countryGroup.classList.remove('hidden');
        langContent.classList.add('hidden');
        versionBar.classList.add('hidden');
        loading.classList.add('hidden');
        // 기존 국가 데이터가 캐시에 있으면 바로 표시
        if (countryDataCache[currentCountryCode]) {
            countryContent.classList.remove('hidden');
        } else {
            countryContent.classList.add('hidden');
            loadCountryMasterData(currentCountryCode);
        }
    }
}

async function loadCountryMasterData(countryCode = 'KR', forceRefresh = false) {
    currentCountryCode = countryCode;

    document.querySelectorAll('#md-country-btn-group .md-lang-btn').forEach(b => b.classList.remove('active'));
    const activeBtn = document.getElementById(`md-country-${countryCode}`);
    if (activeBtn) activeBtn.classList.add('active');

    if (!forceRefresh && countryDataCache[countryCode]) {
        renderCountryDataUI(countryDataCache[countryCode]);
        return;
    }

    document.getElementById('md-loading').classList.remove('hidden');
    document.getElementById('md-country-content').classList.add('hidden');
    document.getElementById('md-version-bar').classList.add('hidden');

    try {
        let payload;

        if (isLocalEnvironment()) {
            console.log(`[로컬] MasterData 국가 파일들에서 조립 로드 (country: ${countryCode})`);
            const fetchJson = async (path) => {
                const r = await fetch(path);
                if (!r.ok) { console.warn(`[로컬] 파일 없음: ${path}`); return null; }
                return r.json();
            };
            const [curriculum, levelTest] = await Promise.all([
                fetchJson(`MasterData/${countryCode}/CurriculumMasterData.json`),
                fetchJson(`MasterData/${countryCode}/LevelTestMasterData.json`),
            ]);
            payload = {
                nationalCurriculumMasterData: curriculum,
                nationalLevelTestCurriculumData: levelTest,
            };
        } else {
            const now = new Date();
            const offsetMin = -now.getTimezoneOffset();
            const sign = offsetMin >= 0 ? '+' : '-';
            const absMin = Math.abs(offsetMin);
            const pad2 = n => String(n).padStart(2, '0');
            const offsetStr = offsetMin === 0
                ? '+00:00'
                : `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
            const clientDatetime = `${now.getFullYear()}-${pad2(now.getMonth()+1)}-${pad2(now.getDate())}` +
                `T${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}${offsetStr}`;
            const timezoneIdentifier = Intl.DateTimeFormat().resolvedOptions().timeZone;

            const res = await fetch(`${getMasterApiBase()}/api/v3/app-init/master-data/country-codes/${countryCode}`, {
                headers: {
                    'Client-Datetime': clientDatetime,
                    'Timezone-Identifier': timezoneIdentifier,
                    'App-Version': '3.0.0',
                    'Platform': 'android'
                }
            });

            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.message || `HTTP ${res.status}`);
            }

            const json = await res.json();
            payload = json.data;
        }

        countryDataCache[countryCode] = payload;
        renderCountryDataUI(payload);
    } catch (e) {
        document.getElementById('md-loading').classList.add('hidden');
        showToast('국가 코드 데이터 로드 실패: ' + e.message, 'error');
    }
}

function renderCountryDataUI(payload) {
    document.getElementById('md-loading').classList.add('hidden');

    const curriculum = payload.nationalCurriculumMasterData ?? {};
    const levelTest  = payload.nationalLevelTestCurriculumData ?? {};

    // 버전 바
    const versionBar = document.getElementById('md-version-bar');
    const parts = [];
    if (curriculum.masterDataVersion !== undefined)
        parts.push(`<span class="bg-slate-100 px-2 py-0.5 rounded font-mono text-[11px]"><span class="font-bold text-slate-600">국가커리큘럼</span> v${curriculum.masterDataVersion}</span>`);
    if (levelTest.masterDataVersion !== undefined)
        parts.push(`<span class="bg-slate-100 px-2 py-0.5 rounded font-mono text-[11px]"><span class="font-bold text-slate-600">레벨테스트</span> v${levelTest.masterDataVersion}</span>`);
    const countryCode = curriculum.countryCode ?? levelTest.countryCode ?? currentCountryCode;
    versionBar.innerHTML = `<i class="fas fa-tag text-slate-400"></i><span class="font-bold text-slate-600">버전</span>${parts.join('')}<span class="ml-auto text-slate-400">Country: <span class="font-mono font-bold text-slate-600">${countryCode}</span></span>`;
    versionBar.classList.remove('hidden');

    // 탭 버튼 생성
    const tabsContainer = document.getElementById('md-country-tabs');
    tabsContainer.innerHTML = '';
    const tabOrder = Object.keys(COUNTRY_TAB_CONFIG);
    tabOrder.forEach((key, idx) => {
        const cfg = COUNTRY_TAB_CONFIG[key];
        const rows = cfg.getData(payload);
        const btn = document.createElement('button');
        btn.className = 'md-tab-btn' + (idx === 0 ? ' active' : '');
        btn.id = `md-country-tab-${key}`;
        btn.innerHTML = `${cfg.label} <span class="md-tab-count">${rows.length.toLocaleString()}</span>`;
        btn.onclick = () => showCountryMdTab(key);
        tabsContainer.appendChild(btn);
    });

    document.getElementById('md-country-search').value = '';
    document.getElementById('md-country-content').classList.remove('hidden');
    showCountryMdTab(tabOrder[0]);
}

function _renderIdList(ids, colorCls = 'bg-indigo-50 text-indigo-700') {
    if (!ids || ids.length === 0) return '<span class="text-slate-300 text-xs">-</span>';
    return `<div class="flex flex-wrap gap-0.5 justify-center">${ids.map(id =>
        `<span class="inline-block px-1 py-0.5 rounded text-[10px] font-mono font-bold ${colorCls}">${id}</span>`
    ).join('')}</div>`;
}

const COUNTRY_TAB_CONFIG = {
    supremeChapter: {
        label: '대단원',
        getData: p => {
            const chapters = p.nationalCurriculumMasterData?.nationalChapters ?? [];
            const stages   = p.nationalCurriculumMasterData?.nationalStages ?? [];
            return (p.nationalCurriculumMasterData?.nationalSupremeChapters ?? []).map(sc => {
                const myChapters = chapters.filter(c => c.nationalSupremeChapterId === sc.nationalSupremeChapterId);
                const myChapterIds = new Set(myChapters.map(c => c.nationalChapterId));
                const myStages = stages.filter(s => myChapterIds.has(s.nationalChapterId));
                return { ...sc, _chapters: myChapters, _stages: myStages };
            });
        },
        columns: [
            { label: 'ID',        key: 'nationalSupremeChapterId', cls: 'text-center font-mono text-xs font-bold text-indigo-700' },
            { label: '레벨',      key: 'level',                    cls: 'text-center font-bold' },
            { label: '순서',      key: 'sequence',                 cls: 'text-center' },
            { label: '소단원 수', key: row => `<span class="font-bold text-blue-600">${row._chapters.length}</span>`, cls: 'text-center' },
            { label: '소단원 목록', key: row => _renderIdList(row._chapters.map(c => c.nationalChapterId), 'bg-blue-50 text-blue-700'), cls: 'text-center' },
            { label: '스테이지 수', key: row => `<span class="font-bold text-emerald-600">${row._stages.length}</span>`, cls: 'text-center' },
            { label: '스테이지 목록', key: row => _renderIdList(row._stages.map(s => s.nationalStageId), 'bg-emerald-50 text-emerald-700'), cls: 'text-center' },
            { label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
        ]
    },
    chapter: {
        label: '소단원',
        getData: p => {
            const supremeChapters = p.nationalCurriculumMasterData?.nationalSupremeChapters ?? [];
            const stages          = p.nationalCurriculumMasterData?.nationalStages ?? [];
            const scMap = Object.fromEntries(supremeChapters.map(sc => [sc.nationalSupremeChapterId, sc]));
            return (p.nationalCurriculumMasterData?.nationalChapters ?? []).map(c => {
                const parent   = scMap[c.nationalSupremeChapterId] ?? null;
                const myStages = stages.filter(s => s.nationalChapterId === c.nationalChapterId);
                return { ...c, _parent: parent, _stages: myStages };
            });
        },
        columns: [
            { label: '소단원 ID', key: 'nationalChapterId',        cls: 'text-center font-mono text-xs font-bold text-indigo-700' },
            { label: '레벨',      key: row => row._parent?.level ?? '-', cls: 'text-center font-bold text-purple-600' },
            { label: '대단원 ID', key: 'nationalSupremeChapterId', cls: 'text-center font-mono text-xs' },
            { label: '대단원 명', key: row => row._parent?.translation?.translationKey ?? '-', cls: 'text-center text-xs text-slate-500' },
            { label: '순서',      key: 'sequence',                 cls: 'text-center' },
            { label: '스테이지 수', key: row => `<span class="font-bold text-emerald-600">${row._stages.length}</span>`, cls: 'text-center' },
            { label: '스테이지 목록', key: row => _renderIdList(row._stages.map(s => s.nationalStageId), 'bg-emerald-50 text-emerald-700'), cls: 'text-center' },
            { label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
        ]
    },
    stage: {
        label: '스테이지',
        getData: p => {
            const supremeChapters = p.nationalCurriculumMasterData?.nationalSupremeChapters ?? [];
            const chapters        = p.nationalCurriculumMasterData?.nationalChapters ?? [];
            const scMap = Object.fromEntries(supremeChapters.map(sc => [sc.nationalSupremeChapterId, sc]));
            const cMap  = Object.fromEntries(chapters.map(c => [c.nationalChapterId, c]));
            return (p.nationalCurriculumMasterData?.nationalStages ?? []).map(s => {
                const chapter      = cMap[s.nationalChapterId] ?? null;
                const supremeChap  = chapter ? (scMap[chapter.nationalSupremeChapterId] ?? null) : null;
                return { ...s, _chapter: chapter, _supremeChapter: supremeChap };
            });
        },
        columns: [
            { label: '국가스테이지 ID', key: 'nationalStageId',   cls: 'text-center font-mono text-xs font-bold text-indigo-700' },
            { label: '레벨',            key: row => row._supremeChapter?.level ?? '-', cls: 'text-center font-bold text-purple-600' },
            { label: '대단원 ID',       key: row => row._supremeChapter?.nationalSupremeChapterId ?? '-', cls: 'text-center font-mono text-xs' },
            { label: '소단원 ID',       key: 'nationalChapterId', cls: 'text-center font-mono text-xs' },
            { label: '순서',            key: 'sequence',          cls: 'text-center' },
            { label: '스테이지 ID',     key: 'stageId',           cls: 'text-center font-mono text-xs text-blue-600' },
            { label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
        ]
    },
    levelTest: {
        label: '레벨테스트',
        getData: p => p.nationalLevelTestCurriculumData?.levelTestCurriculums ?? [],
        columns: [
            { label: '소단원 ID',  key: 'nationalChapterId', cls: 'text-center font-mono text-xs font-bold text-indigo-700' },
            { label: 'Logic ID',   key: 'logicId',           cls: 'text-center font-mono text-center text-xs ' },
            { label: '정확도',     key: 'accuracy',          cls: 'text-center text-xs' },
            { label: 'Prefab ID', key: 'prefabId', cls: 'text-center font-mono text-center text-xs' },
            { label: '등급 조건',  key: row => (row.gradeConditions ?? []).join(', '), cls: 'text-center text-xs text-slate-500' },
            //{ label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
        ]
    },
};

function showCountryMdTab(tabKey) {
    currentCountryTab = tabKey;
    document.querySelectorAll('#md-country-tabs .md-tab-btn').forEach(b => b.classList.remove('active'));
    const btn = document.getElementById(`md-country-tab-${tabKey}`);
    if (btn) btn.classList.add('active');

    const cached = countryDataCache[currentCountryCode];
    if (!cached) return;

    const cfg = COUNTRY_TAB_CONFIG[tabKey];
    if (!cfg) return;

    countryMdAllRows = cfg.getData(cached);
    document.getElementById('md-country-search').value = '';
    renderCountryTable(countryMdAllRows, cfg.columns);
}

function filterCountryMdTable() {
    const q = document.getElementById('md-country-search').value.toLowerCase().trim();
    const cfg = COUNTRY_TAB_CONFIG[currentCountryTab];
    if (!cfg) return;

    const filtered = q ? countryMdAllRows.filter(row =>
        cfg.columns.some(col => {
            const val = typeof col.key === 'function' ? col.key(row) : row[col.key];
            // HTML 태그 제거 후 검색
            const text = String(val ?? '').replace(/<[^>]*>/g, ' ').toLowerCase();
            return text.includes(q);
        })
    ) : countryMdAllRows;

    countryMdCurrentPage = 1;
    renderCountryTable(filtered, cfg.columns);
}

function renderCountryTable(rows, columns) {
    countryMdFilteredRows = rows;
    countryMdCurrentColumns = columns;
    countryMdCurrentPage = 1;

    const thead = document.getElementById('md-country-thead');
    const countEl = document.getElementById('md-country-row-count');

    thead.innerHTML = '<tr>' + columns.map(c =>
        `<th class="px-4 py-3 font-bold border-b whitespace-nowrap">${c.label}</th>`
    ).join('') + '</tr>';

    countEl.textContent = `${rows.length.toLocaleString()}건`;
    _renderCountryTableBody(rows, columns);
}

function _renderCountryTableBody(rows, columns) {
    const tbody = document.getElementById('md-country-tbody');

    if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${columns.length}" class="text-center py-10 text-gray-400">결과 없음</td></tr>`;
        document.getElementById('md-country-pagination').innerHTML = '';
        return;
    }

    const start = (countryMdCurrentPage - 1) * MD_PAGE_SIZE;
    const pageRows = rows.slice(start, start + MD_PAGE_SIZE);
    const globalOffset = start;

    tbody.innerHTML = pageRows.map((row, i) =>
        '<tr class="hover:bg-slate-50/50 transition">' +
        columns.map(col => {
            const raw = typeof col.key === 'function' ? col.key(row, globalOffset + i) : row[col.key];
            const val = raw !== null && raw !== undefined
                ? (typeof raw === 'object' ? JSON.stringify(raw) : raw)
                : '-';
            return `<td class="px-4 py-2.5 border-b border-gray-100 ${col.cls ?? ''}">${val}</td>`;
        }).join('') +
        '</tr>'
    ).join('');

    _buildMdPagination('md-country-pagination', rows.length, countryMdCurrentPage, MD_PAGE_SIZE, 'changeCountryMdPage');
}


function renderMasterDataUI(payload) {

    document.getElementById('md-loading').classList.add('hidden');

    const { masterData, appConfig } = payload;

    // 버전 바 업데이트
    const versionBar = document.getElementById('md-version-bar');
    const sections = [
        { key: 'translationMasterData', label: '번역' },
        { key: 'stageMasterData', label: '스테이지' },
        { key: 'titleMasterData', label: '타이틀' },
        { key: 'rewardMasterData', label: '보상' },
        { key: 'videoMasterData', label: '비디오' },
        { key: 'inAppProductMasterData', label: '인앱결제' },
        { key: 'conceptNoteMasterData', label: '개념노트' },
        { key: 'friendsAvatarMasterData', label: '아바타' },
        { key: 'badWordMasterData', label: '금지어' },
    ];
    const versionHtml = sections.map(s => {
        const v = masterData[s.key]?.masterDataVersion;
        return v !== undefined ? `<span class="bg-slate-100 px-2 py-0.5 rounded font-mono text-[11px]"><span class="font-bold text-slate-600">${s.label}</span> v${v}</span>` : '';
    }).filter(Boolean).join('');
    versionBar.innerHTML = `<i class="fas fa-tag text-slate-400"></i><span class="font-bold text-slate-600">버전</span>${versionHtml}` +
        (appConfig ? `<span class="ml-auto text-slate-400">Addressable: <span class="font-mono font-bold text-slate-600">${appConfig.addressableVersion}</span></span>` : '');
    versionBar.classList.remove('hidden');

    // 카운트 뱃지 업데이트
    const counts = {
        translation: masterData.translationMasterData?.translations?.length ?? 0,
        stage: masterData.stageMasterData?.stages?.length ?? 0,
        title: masterData.titleMasterData?.titles?.length ?? 0,
        reward: masterData.rewardMasterData?.rewards?.length ?? 0,
        video: masterData.videoMasterData?.videos?.length ?? 0,
        inappproduct: masterData.inAppProductMasterData?.inAppProducts?.length ?? 0,
        conceptnote: masterData.conceptNoteMasterData?.conceptNotes?.length ?? 0,
        avataritem: masterData.friendsAvatarMasterData?.friendsAvatarItems?.length ?? 0,
        avatarset: masterData.friendsAvatarMasterData?.friendsAvatarSets?.length ?? 0,
        badword: masterData.badWordMasterData?.words?.length ?? 0,
    };
    Object.entries(counts).forEach(([tab, cnt]) => {
        const el = document.getElementById(`mdcnt-${tab}`);
        if (el) el.textContent = cnt.toLocaleString();
    });

    document.getElementById('md-content').classList.remove('hidden');
    document.getElementById('md-search').value = '';
    showMdTab(currentMdTab);
}

// 스테이지 ID 추출 (description에서 "(stageId: 40411)" 패턴 파싱)
function extractStageId(text) {
    if (!text) return null;
    const match = text.match(/\(stageId:\s*(\d+)\)/i);
    return match ? parseInt(match[1]) : null;
}

// 스테이지 정보 모달 열기
function openStageInfoModal(stageId) {
    const modal = document.getElementById('stageInfoModal');
    const body = document.getElementById('stage-modal-body');
    const subtitle = document.getElementById('stage-modal-subtitle');

    subtitle.textContent = `stageId: ${stageId}`;
    body.innerHTML = '<div class="text-center text-gray-400 py-10"><i class="fas fa-spinner fa-spin text-lg mr-2"></i>불러오는 중...</div>';
    modal.classList.remove('hidden');

    // 고정 스테이지 데이터 (language master — ko > en > ja 순으로 탐색)
    let langStageData = null;
    for (const lang of ['ko', 'en', 'ja']) {
        const cache = masterDataCache[lang];
        if (cache) {
            const found = (cache.masterData?.stageMasterData?.stages ?? []).find(s => s.stageId === stageId);
            if (found) { langStageData = found; break; }
        }
    }

    // 국가별 스테이지 데이터 (stageId 필드 기준 매칭)
    const countryLabels = { KR: '🇰🇷 KR (한국)', EN: '🇺🇸 EN (영어권)', JP: '🇯🇵 JP (일본)' };
    const countryResults = [];
    for (const [code, label] of Object.entries(countryLabels)) {
        const cache = countryDataCache[code];
        if (!cache) continue;
        const allStages  = cache.nationalCurriculumMasterData?.nationalStages ?? [];
        const chapters   = cache.nationalCurriculumMasterData?.nationalChapters ?? [];
        const supremeChaps = cache.nationalCurriculumMasterData?.nationalSupremeChapters ?? [];
        const found = allStages.find(s => s.stageId === stageId);
        if (!found) continue;
        const chapter      = chapters.find(c => c.nationalChapterId === found.nationalChapterId) ?? null;
        const supremeChap  = chapter ? (supremeChaps.find(sc => sc.nationalSupremeChapterId === chapter.nationalSupremeChapterId) ?? null) : null;
        countryResults.push({ code, label, stage: found, chapter, supremeChap });
    }

    // ─── 렌더링 ───────────────────────────────────────────────────────────
    let html = '';

    // ① 고정 스테이지 섹션
    html += `
    <div>
        <h4 class="text-[11px] font-black text-slate-400 uppercase tracking-widest mb-3 flex items-center gap-2">
            <span class="inline-flex items-center justify-center w-5 h-5 bg-blue-100 rounded-full"><i class="fas fa-database text-blue-500 text-[9px]"></i></span>
            고정 스테이지 마스터 데이터
        </h4>`;
    if (langStageData) {
        html += `
        <div class="bg-slate-50 rounded-2xl border border-slate-200 p-5">
            <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
                ${_stageField('Stage ID', langStageData.stageId, 'blue')}
                ${_stageField('문제 수', langStageData.problemCount, 'indigo')}
                ${_stageField('Pen Type', langStageData.penType ?? '-', 'slate')}
                ${_stageField('Input Type', langStageData.inputType ?? '-', 'slate')}
                ${_stageField('1% 제한시간', langStageData.second1 != null ? langStageData.second1 + 's' : '-', 'slate')}
                ${_stageField('10% 제한시간', langStageData.second10 != null ? langStageData.second10 + 's' : '-', 'slate')}
                ${_stageField('30% 제한시간', langStageData.second30 != null ? langStageData.second30 + 's' : '-', 'slate')}
                ${_stageField('50% 제한시간', langStageData.second50 != null ? langStageData.second50 + 's' : '-', 'slate')}
            </div>
            <div class="flex flex-wrap gap-3 pt-3 border-t border-slate-200">
                <div class="flex-1 min-w-0">
                    <p class="text-[10px] text-slate-400 uppercase font-bold mb-1 tracking-wide">Code</p>
                    <p class="font-mono text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 px-3 py-1.5 rounded-lg truncate">${langStageData.code ?? '-'}</p>
                </div>
                ${langStageData.prefab ? `
                <div class="flex-1 min-w-0">
                    <p class="text-[10px] text-slate-400 uppercase font-bold mb-1 tracking-wide">Prefab</p>
                    <p class="font-mono text-xs text-purple-700 bg-purple-50 border border-purple-100 px-3 py-1.5 rounded-lg truncate">${langStageData.prefab}</p>
                </div>` : ''}
            </div>
        </div>`;
    } else {
        html += `
        <div class="bg-slate-50 rounded-2xl border border-dashed border-slate-300 p-6 text-center text-slate-400 text-sm">
            <i class="fas fa-database mr-1 opacity-50"></i> 데이터 없음
            <p class="text-xs mt-1 text-slate-300">언어 마스터 데이터가 로드되지 않았습니다.</p>
        </div>`;
    }
    html += `</div>`;

    // ② 국가별 스테이지 섹션
    html += `
    <div>
        <h4 class="text-[11px] font-black text-slate-400 uppercase tracking-widest mb-3 flex items-center gap-2">
            <span class="inline-flex items-center justify-center w-5 h-5 bg-emerald-100 rounded-full"><i class="fas fa-globe text-emerald-500 text-[9px]"></i></span>
            국가별 스테이지 데이터
        </h4>`;
    if (countryResults.length > 0) {
        html += `<div class="space-y-3">`;
        for (const { label, stage, chapter, supremeChap } of countryResults) {
            const levelColor = { 1:'purple', 2:'blue', 3:'indigo', 4:'teal' }[supremeChap?.level] ?? 'slate';
            html += `
            <div class="bg-slate-50 rounded-2xl border border-slate-200 p-4">
                <div class="flex items-center gap-2 mb-3">
                    <span class="text-base font-black text-slate-700">${label}</span>
                </div>
                <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
                    ${_stageField('국가스테이지 ID', stage.nationalStageId, 'emerald')}
                    ${_stageField('스테이지 ID', stage.stageId, 'blue')}
                    ${supremeChap ? _stageField('대단원 ID', chapter?.nationalSupremeChapterId ?? '-', 'slate') : ''}
                    ${chapter ? _stageField('소단원 ID', stage.nationalChapterId, 'slate') : ''}
                    ${supremeChap ? _stageField('레벨', supremeChap.level +  ' 레벨', levelColor) : ''}
                    ${supremeChap ? _stageField('대단원 순서', supremeChap.sequence ?? '-', 'slate') : ''}
                    ${chapter ? _stageField('소단원 순서', chapter.sequence ?? '-', 'slate') : ''}
                    ${_stageField('스테이지 순서', stage.sequence ?? '-', 'slate')}

                </div>
                ${stage.translation?.translationKey ? `
                <div class="pt-3 border-t border-slate-200">
                    <p class="text-[10px] text-slate-400 uppercase font-bold mb-1 tracking-wide">Translation Key</p>
                    <p class="font-mono text-xs text-indigo-700 bg-indigo-50 border border-indigo-100 px-3 py-1.5 rounded-lg inline-block">${stage.translation.translationKey}</p>
                </div>` : ''}
                ${supremeChap?.translation?.translationKey ? `
                <div class="pt-2 mt-1">
                    <p class="text-[10px] text-slate-400 uppercase font-bold mb-1 tracking-wide">대단원 명 (Translation Key)</p>
                    <p class="font-mono text-xs text-purple-700 bg-purple-50 border border-purple-100 px-3 py-1.5 rounded-lg inline-block">${supremeChap.translation.translationKey}</p>
                </div>` : ''}
            </div>`;
        }
        html += `</div>`;
    } else {
        html += `
        <div class="bg-slate-50 rounded-2xl border border-dashed border-slate-300 p-6 text-center text-slate-400 text-sm">
            <i class="fas fa-globe mr-1 opacity-50"></i> 국가별 데이터 없음
            <p class="text-xs mt-1 text-slate-300">국가 마스터 데이터가 로드되지 않았습니다.</p>
        </div>`;
    }
    html += `</div>`;

    body.innerHTML = html;
}

// 스테이지 정보 필드 카드 렌더링 헬퍼
function _stageField(label, value, color = 'slate') {
    const colorMap = {
        blue:    'text-blue-700 bg-blue-50 border-blue-100',
        indigo:  'text-indigo-700 bg-indigo-50 border-indigo-100',
        emerald: 'text-emerald-700 bg-emerald-50 border-emerald-100',
        purple:  'text-purple-700 bg-purple-50 border-purple-100',
        teal:    'text-teal-700 bg-teal-50 border-teal-100',
        slate:   'text-slate-700 bg-white border-slate-200',
    };
    const cls = colorMap[color] ?? colorMap.slate;
    return `
    <div class="flex flex-col gap-1">
        <p class="text-[10px] text-slate-400 uppercase font-bold tracking-wide truncate">${label}</p>
        <p class="text-sm font-bold ${cls} border px-2.5 py-1.5 rounded-lg text-center">${value ?? '-'}</p>
    </div>`;
}

// 아바타 아이템 이미지 경로 후보 목록 생성 (대소문자 변형 포함)
function getAvatarItemImageCandidates(item) {
    const type1 = item.type1;
    const f = item.fileName;
    if (!f) return [];
    // 여러 경로 후보에서 _Icon.png / _icon.png 변형을 모두 생성
    const variants = (...bases) => bases.flatMap(b => [`${b}_Icon.png`, `${b}_icon.png`]);
    const MAP = {
        'BACK_ACCESSORIES': variants(
            `Avatar/BACK_ACCESSORIES/AccB${f}/AccB_${f}`,
            `Avatar/BACK_ACCESSORIES/AccB${f}/accB_${f}`,
            `Avatar/BACK_ACCESSORIES/AccB${f}/accb_${f}`,
            `Avatar/BACK_ACCESSORIES/accB${f}/AccB_${f}`,
            `Avatar/BACK_ACCESSORIES/accB${f}/accB_${f}`,
            `Avatar/BACK_ACCESSORIES/accb${f}/accb_${f}`,
        ),
        'HAT': variants(
            `Avatar/HAT/Hat${f}/Hat_${f}`,
            `Avatar/HAT/Hat${f}/hat_${f}`,
            `Avatar/HAT/hat${f}/Hat_${f}`,
            `Avatar/HAT/hat${f}/hat_${f}`,
        ),
        'HEAD_ACCESSORIES': variants(
            `Avatar/HEAD_ACCESSORIES/AccH${f}/AccH_${f}`,
            `Avatar/HEAD_ACCESSORIES/AccH${f}/accH_${f}`,
            `Avatar/HEAD_ACCESSORIES/AccH${f}/acch_${f}`,
            `Avatar/HEAD_ACCESSORIES/accH${f}/AccH_${f}`,
            `Avatar/HEAD_ACCESSORIES/accH${f}/accH_${f}`,
            `Avatar/HEAD_ACCESSORIES/acch${f}/acch_${f}`,
        ),
        'PANTS': variants(
            `Avatar/PANTS/Pants${f}/Pants_${f}`,
            `Avatar/PANTS/Pants${f}/pants_${f}`,
            `Avatar/PANTS/pants${f}/Pants_${f}`,
            `Avatar/PANTS/pants${f}/pants_${f}`,
        ),
        'SUIT': variants(
            `Avatar/SUIT/Suit${f}/Suit_${f}`,
            `Avatar/SUIT/Suit${f}/suit_${f}`,
            `Avatar/SUIT/suit${f}/Suit_${f}`,
            `Avatar/SUIT/suit${f}/suit_${f}`,
        ),
        'TOP': variants(
            `Avatar/TOP/Top${f}/Top_${f}`,
            `Avatar/TOP/Top${f}/top_${f}`,
            `Avatar/TOP/top${f}/Top_${f}`,
            `Avatar/TOP/top${f}/top_${f}`,
        ),
        'WEAPON': variants(
            `Avatar/WEAPON/Weapon${f}/Weapon_${f}`,
            `Avatar/WEAPON/Weapon${f}/weapon_${f}`,
            `Avatar/WEAPON/weapon${f}/Weapon_${f}`,
            `Avatar/WEAPON/weapon${f}/weapon_${f}`,
        ),
    };
    return MAP[type1] ?? [];
}

// 아바타 아이템 이미지 경로 생성 (첫 번째 후보 반환)
function getAvatarItemImagePath(item) {
    return getAvatarItemImageCandidates(item)[0] ?? null;
}

const MD_TAB_CONFIG = {
    translation: {
        getData: md => md.translationMasterData?.translations ?? [],
        columns: [
            { label: 'Translation Key', key: 'translationKey', cls: 'text-center font-mono text-xs text-indigo-700 break-all w-1/2' },
            { label: 'Value', key: 'value', cls: 'text-center text-slate-700 w-1/2' },
        ]
    },
    stage: {
        getData: md => md.stageMasterData?.stages ?? [],
        columns: [
            { label: 'ID', key: 'stageId', cls: 'text-center font-mono text-xs' },
            { label: 'Code', key: 'code', cls: 'text-center font-mono text-xs text-indigo-700' },
            { label: '문제 수', key: 'problemCount', cls: 'text-center' },
            { label: 'Sec 1%', key: 'second1', cls: 'text-center text-xs' },
            { label: 'Sec 10%', key: 'second10', cls: 'text-center text-xs' },
            { label: 'Sec 30%', key: 'second30', cls: 'text-center text-xs' },
            { label: 'Sec 50%', key: 'second50', cls: 'text-center text-xs' },
            { label: 'Pen', key: 'penType', cls: 'text-center text-xs' },
            { label: 'Input', key: 'inputType', cls: 'text-center text-xs', sortable: true },
            { label: 'Prefab', key: 'prefab', cls: 'text-center font-mono text-xs text-slate-500' },
        ]
    },
    title: {
        getData: md => md.titleMasterData?.titles ?? [],
        columns: [
            { label: 'ID', key: 'titleId', cls: 'text-center font-mono text-xs' },
            { label: 'Code', key: 'code', cls: 'text-center font-mono text-xs text-indigo-700 break-all min-w-[200px]' },
            { label: '카테고리', key: 'category', cls: 'text-center text-xs' },
            { label: '등급', key: 'grade', cls: 'text-center text-xs' },
            { label: 'Target', key: 'targetCount', cls: 'text-center text-xs' },
            { label: 'Thumbnail', key: row => `<div class="truncate" title="${row.thumbnailImage ?? ''}">${row.thumbnailImage ?? '-'}</div>`, cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '100px' },
            { label: 'Translation Key', key: row => `<div class="truncate" title="${row.nameTranslation?.translationKey ?? ''}">${row.nameTranslation?.translationKey ?? '-'}</div>`, cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '160px' },
        ]
    },
    reward: {
        getData: md => md.rewardMasterData?.rewards ?? [],
        columns: [
            { label: 'ID', key: 'rewardId', cls: 'text-center font-mono text-xs' },
            { label: 'Code', key: 'code', cls: 'text-center font-mono text-xs text-indigo-700 break-all min-w-[180px]' },
            { label: 'Type', key: 'type', cls: 'text-center text-xs' },
            { label: 'Frame', key: row => `<div class="truncate" title="${row.rewardFrame ?? ''}">${row.rewardFrame ?? '-'}</div>`, cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '100px' },
            { label: 'Icon', key: row => `<div class="truncate" title="${row.rewardIcon ?? ''}">${row.rewardIcon ?? '-'}</div>`, cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '140px' },
            { label: '랭킹', key: row => row.isRankEligible ? '✅' : '❌', cls: 'text-center', maxWidth: '100px' },
        ]
    },
    video: {
        getData: md => md.videoMasterData?.videos ?? [],
        columns: [
            { label: 'ID', key: 'videoId', cls: 'text-center font-mono text-xs' },
            { label: 'Level', key: 'level', cls: 'text-center' },
            { label: 'Seq', key: 'sequence', cls: 'text-center' },
            { label: '제목', key: 'title', cls: 'text-center text-slate-700 min-w-[200px]' },
            { label: '길이(초)', key: 'durationSeconds', cls: 'text-center text-xs' },
            { label: 'Thumbnail', key: row => `<div class="truncate" title="${row.thumbnailImage ?? ''}">${row.thumbnailImage ?? '-'}</div>`, cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '100px' },
        ]
    },
    inappproduct: {
        getData: md => md.inAppProductMasterData?.inAppProducts ?? [],
        columns: [
            { label: 'ID', key: 'inAppProductId', cls: 'text-center font-mono text-xs' },
            { label: 'Product ID', key: 'productId', cls: 'text-center font-mono text-xs text-indigo-700 break-all' },
            { label: 'Android ID', key: 'androidProductId', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
            { label: 'iOS ID', key: 'iosProductId', cls: 'text-center font-mono text-xs text-slate-500 break-all' },
            { label: '일수', key: 'days', cls: 'text-center font-bold' },
        ]
    },
    conceptnote: {
        getData: md => md.conceptNoteMasterData?.conceptNotes ?? [],
        columns: [
            { label: 'ID', key: 'conceptNoteId', cls: 'text-center font-mono text-xs' },
            { label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-indigo-700' },
            { label: '이미지 수', key: row => row.images?.length ?? 0, cls: 'text-center' },
            { label: '이미지 목록', key: row => (row.images ?? []).join(', '), cls: 'text-center font-mono text-xs text-slate-500' },
        ]
    },
    avataritem: {
        getData: md => md.friendsAvatarMasterData?.friendsAvatarItems ?? [],
        columns: [
            { label: '이미지', key: row => {
                const candidates = getAvatarItemImageCandidates(row);
                if (!candidates.length) return '<span class="text-slate-300 text-xs">-</span>';
                const cAttr = JSON.stringify(candidates).replace(/"/g, '&quot;');
                return `<img src="${candidates[0]}" alt="${row.friendsAvatarItemId}" class="w-20 h-20 object-contain mx-auto rounded" data-c="${cAttr}" data-ci="0" onerror="var ci=+this.dataset.ci+1,ca=JSON.parse(this.dataset.c);this.dataset.ci=ci;if(ci<ca.length){this.src=ca[ci]}else{this.style.display='none';this.nextElementSibling.style.display='inline'}"><span class="text-slate-300 text-xs hidden">없음</span>`;
            }, cls: 'text-center w-28' },
            { label: 'ID', key: 'friendsAvatarItemId', cls: 'text-center font-mono text-xs' },
            { label: 'Type1', key: 'type1', cls: 'text-center text-xs', maxWidth: '100px' },
            { label: 'Type2', key: 'type2', cls: 'text-center text-xs', maxWidth: '100px' },
            { label: 'ItemInfoType2', key: 'itemInfoType2', cls: 'text-center text-xs' },
            { label: 'Character', key: 'friendsAvatarCharacterId', cls: 'text-center', maxWidth: '100px' },
            { label: '가격', key: 'price', cls: 'text-center font-bold' },
            { label: '출시 회차', key: 'releaseRound', cls: 'text-center text-xs', maxWidth: '50px' },
            { label: 'File', key: 'fileName', cls: 'text-center font-mono text-xs text-slate-500', maxWidth: '50px' },
        ]
    },
    avatarset: {
        getData: md => md.friendsAvatarMasterData?.friendsAvatarSets ?? [],
        columns: [
            { label: 'ID', key: 'friendsAvatarSetId', cls: 'text-center font-mono text-xs' },
            { label: 'Type', key: 'type', cls: 'text-center text-xs text-indigo-700', maxWidth: '50px' },
            { label: 'ItemInfoType2', key: 'itemInfoType2', cls: 'text-center text-xs' },
            { label: 'Character', key: 'friendsAvatarCharacterId', cls: 'text-center', maxWidth: '50px' },
            { label: '출시 회차', key: 'releaseRound', cls: 'text-center text-xs', maxWidth: '50px' },
            { label: '아이템 수', key: row => row.friendsAvatarItemIds?.length ?? 0, cls: 'text-center', maxWidth: '50px' },
            { label: 'Translation Key', key: row => row.translation?.translationKey ?? '-', cls: 'text-center font-mono text-xs text-slate-500' },
        ]
    },
    badword: {
        getData: md => (md.badWordMasterData?.words ?? []).map(w => ({ word: w })),
        columns: [
            { label: '#', key: (_, i) => i + 1, cls: 'text-center text-xs text-slate-400 w-12' },
            { label: '금지어', key: 'word', cls: 'text-center font-bold text-red-600' },
        ]
    },
};

function showMdTab(tab) {
    currentMdTab = tab;
    document.querySelectorAll('.md-tab-btn').forEach(b => b.classList.remove('active'));
    const btn = document.getElementById(`mdtab-${tab}`);
    if (btn) btn.classList.add('active');

    const payload = masterDataCache[currentMasterLang];
    if (!payload) return;

    const config = MD_TAB_CONFIG[tab];
    if (!config) return;

    mdAllRows = config.getData(payload.masterData);
    mdInputSortDir = null;
    document.getElementById('md-search').value = '';
    renderMdTable(mdAllRows, config.columns);
}

function filterMdTable() {
    const q = document.getElementById('md-search').value.toLowerCase().trim();
    const config = MD_TAB_CONFIG[currentMdTab];
    if (!config) return;
    const filtered = q ? mdAllRows.filter(row =>
        config.columns.some(col => {
            const val = typeof col.key === 'function' ? col.key(row, 0) : row[col.key];
            return String(val ?? '').toLowerCase().includes(q);
        })
    ) : mdAllRows;
    mdCurrentPage = 1;
    renderMdTable(filtered, config.columns);
}

function renderMdTable(rows, columns) {
    mdFilteredRows = rows;
    mdCurrentColumns = columns;
    mdCurrentPage = 1;

    const table = document.getElementById('md-table');
    const thead = document.getElementById('md-thead');
    const countEl = document.getElementById('md-row-count');

    // colgroup으로 컬럼 너비 고정 (table-layout: fixed 전제)
    const existingColgroup = table.querySelector('colgroup');
    if (existingColgroup) existingColgroup.remove();
    const colgroup = document.createElement('colgroup');
    columns.forEach(c => {
        const col = document.createElement('col');
        if (c.maxWidth) col.style.width = c.maxWidth;
        colgroup.appendChild(col);
    });
    table.insertBefore(colgroup, thead);
    table.style.tableLayout = 'fixed';

    // 헤더
    thead.innerHTML = '<tr>' + columns.map(c => {
        if (c.sortable) {
            return `<th class="px-4 py-3 font-bold border-b whitespace-nowrap text-center overflow-hidden">
                <button onclick="toggleMdInputSort()" class="inline-flex items-center gap-1 hover:text-blue-600 transition">
                    ${c.label}
                    <i id="md-input-sort-icon" class="fas fa-sort text-gray-400 text-xs"></i>
                </button>
            </th>`;
        }
        return `<th class="px-4 py-3 font-bold border-b whitespace-nowrap text-center overflow-hidden">${c.label}</th>`;
    }).join('') + '</tr>';

    countEl.textContent = `${rows.length.toLocaleString()}건`;
    _renderMdTableBody(rows, columns);
}

function _renderMdTableBody(rows, columns) {
    const tbody = document.getElementById('md-tbody');

    if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${columns.length}" class="text-center py-10 text-gray-400">결과 없음</td></tr>`;
        document.getElementById('md-pagination').innerHTML = '';
        return;
    }

    // Input 정렬 적용
    const iconEl = document.getElementById('md-input-sort-icon');
    if (mdInputSortDir !== null) {
        rows = [...rows].sort((a, b) => {
            const va = a.inputType ?? 0;
            const vb = b.inputType ?? 0;
            return mdInputSortDir === 'asc' ? va - vb : vb - va;
        });
        if (iconEl) iconEl.className = `fas fa-sort-${mdInputSortDir === 'asc' ? 'up' : 'down'} text-blue-500 text-xs`;
    } else {
        if (iconEl) iconEl.className = 'fas fa-sort text-gray-400 text-xs';
    }

    const start = (mdCurrentPage - 1) * MD_PAGE_SIZE;
    const pageRows = rows.slice(start, start + MD_PAGE_SIZE);
    const globalOffset = start;

    tbody.innerHTML = pageRows.map((row, i) =>
        '<tr class="hover:bg-slate-50/50 transition">' +
        columns.map(col => {
            const val = typeof col.key === 'function' ? col.key(row, globalOffset + i) : (row[col.key] ?? '-');
            const ovf = col.maxWidth ? ' style="overflow:hidden"' : '';
            return `<td class="px-4 py-2.5 border-b border-gray-100 ${col.cls ?? ''}"${ovf}>${val}</td>`;
        }).join('') +
        '</tr>'
    ).join('');

    _buildMdPagination('md-pagination', rows.length, mdCurrentPage, MD_PAGE_SIZE, 'changeMdPage');
}

/* ===================== 랭킹 ===================== */

const RANKING_DEVICE_ID = '71709';                 // 고정 디바이스 ID
const RANKING_DEFAULT_PROFILE_ID = '264202';       // 기본 프로필 ID
const RANKING_CHARACTER_NAME = ['에러', '뚜이', '나누', '고고', '배로', '라니', '마크'];

// 랭킹 종류 (추가 시 여기에만 등록하면 탭이 생성됨)
const RANKING_TYPES = [
    { key: 'coin', label: '코인', path: 'coin' },
];

let rankingType = 'coin';
let rankingCurrentPage = 1;
let rankingData = null;       // 마지막 응답 data
let rankingLastArgs = null;   // 마지막 렌더 인자 (마스터 데이터 로드 후 재렌더용)
let rankingCountdownTimer = null;
let rankingRemainingSeconds = 0;
let rankingLoadSeq = 0;       // 응답 경합 방지용
let rankingTotalCount = null; // 현재 조회 조건의 전체 인원 수
let rankingTotalKey = null;   // 전체 인원 수 캐시 키 (조회 조건)
let rankingScoreCache = new Map(); // 순위 → 점수 (점수 검색 이분 탐색용)
let rankingProbeCount = 0;    // 점수 검색 시 실제 조회 횟수
let rankingHighlightRank = null; // 상위 N% 검색으로 찾은 순위 (해당 행 강조)

// 재조회 없이 마지막 응답으로 다시 그리기
function rerenderRanking() {
    if (rankingLastArgs) renderRankingData(...rankingLastArgs);
}

// 랭킹은 운영 서버 데이터만 조회한다 (검수 서버 설정과 무관)
function getRankingApiBase() {
    return MASTER_API_BASE_PROD;
}

function _renderRankingTypeTabs() {
    const wrap = document.getElementById('rk-type-tabs');
    if (!wrap) return;
    wrap.innerHTML = RANKING_TYPES.map(t =>
        `<button onclick="switchRankingType('${t.key}')" id="rktab-${t.key}" class="md-tab-btn${t.key === rankingType ? ' active' : ''}">${t.label}</button>`
    ).join('');
}

function switchRankingType(key) {
    if (rankingType === key) return;
    rankingType = key;
    _renderRankingTypeTabs();
    loadRankingData(1);
}

// ISO 3166-1 alpha-2 → 국기 이모지
function _rkFlag(code) {
    if (typeof code !== 'string' || code.length !== 2) return '';
    return String.fromCodePoint(...[...code.toUpperCase()].map(c => 127397 + c.charCodeAt(0)));
}

function _rkEsc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// java 기준 포맷: yyyy-MM-dd'T'HH:mm:ssxxx (Z 인 경우 +00:00)
function _rkClientDatetime() {
    const now = new Date();
    const offsetMin = -now.getTimezoneOffset();
    const pad2 = n => String(n).padStart(2, '0');
    const sign = offsetMin >= 0 ? '+' : '-';
    const absMin = Math.abs(offsetMin);
    const offsetStr = offsetMin === 0 ? '+00:00' : `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}` +
        `T${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}${offsetStr}`;
}

function _rkHeaders(profileId) {
    return {
        'Client-Datetime': _rkClientDatetime(),
        'Timezone-Identifier': Intl.DateTimeFormat().resolvedOptions().timeZone,
        'App-Version': currentAppVersion || '3.0.0',
        'Platform': 'android',
        'Device-Id': RANKING_DEVICE_ID,
        'Profile-Id': String(profileId),
    };
}

// 캐시된 마스터 데이터에서 타이틀 / 아바타 아이템 조회용 맵 생성
function _rkBuildMasterMaps() {
    const maps = { title: {}, item: {} };
    for (const lang of ['ko', 'en', 'ja']) {
        const md = masterDataCache[lang]?.masterData;
        if (!md) continue;
        const translations = {};
        (md.translationMasterData?.translations ?? []).forEach(t => { translations[t.translationKey] = t.value; });
        (md.titleMasterData?.titles ?? []).forEach(t => {
            maps.title[t.titleId] = translations[t.nameTranslation?.translationKey] || t.code || null;
        });
        (md.friendsAvatarMasterData?.friendsAvatarItems ?? []).forEach(it => {
            maps.item[it.friendsAvatarItemId] = { type1: it.type1, fileName: it.fileName };
        });
        if (Object.keys(maps.title).length > 0 || Object.keys(maps.item).length > 0) break;
    }
    return maps;
}

function _rkItemIcons(itemIds, itemMap) {
    if (!Array.isArray(itemIds) || itemIds.length === 0) return '<span class="text-slate-300">-</span>';
    return `<div class="flex flex-wrap gap-1 justify-center">` + itemIds.map(id => {
        const info = itemMap[id];
        const candidates = info ? getAvatarItemImageCandidates(info) : [];
        if (candidates.length === 0) {
            return `<span class="font-mono text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded" title="마스터 데이터 없음">${id}</span>`;
        }
        const cAttr = JSON.stringify(candidates).replace(/"/g, '&quot;');
        return `<img src="${candidates[0]}" alt="${id}" title="${id}" class="w-8 h-8 object-contain rounded bg-slate-50 border border-slate-100 cursor-pointer"
            data-c="${cAttr}" data-ci="0"
            onerror="var ci=+this.dataset.ci+1,ca=JSON.parse(this.dataset.c);this.dataset.ci=ci;if(ci&lt;ca.length){this.src=ca[ci]}else{this.replaceWith(Object.assign(document.createElement('span'),{className:'font-mono text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded',textContent:this.alt}))}"
            onmousedown="showAvatarItemPreview(event,'${candidates[0]}','${cAttr}')" onmouseup="hideAvatarItemPreview()" onmouseleave="hideAvatarItemPreview()"
            ontouchstart="showAvatarItemPreview(event,'${candidates[0]}','${cAttr}')" ontouchend="hideAvatarItemPreview()">`;
    }).join('') + `</div>`;
}

function _rkTitleCell(titleId, titleMap) {
    if (titleId === null || titleId === undefined) return '<span class="text-slate-300">-</span>';
    const name = titleMap[titleId];
    return name
        ? `<span class="text-slate-700">${_rkEsc(name)}</span> <span class="font-mono text-[10px] text-slate-400">#${titleId}</span>`
        : `<span class="font-mono text-xs text-slate-500">#${titleId}</span>`;
}

function _rkScore(score) {
    const n = Number(score);
    return Number.isFinite(n) ? n.toLocaleString() : _rkEsc(score ?? '-');
}

function _rkRankBadge(rank) {
    const medal = { 1: '🥇', 2: '🥈', 3: '🥉' }[rank];
    return medal
        ? `<span class="text-lg">${medal}</span> <span class="font-black text-slate-700">${rank}</span>`
        : `<span class="font-bold text-slate-600">${rank ?? '-'}</span>`;
}

function _rkFormatDuration(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '-';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const pad2 = n => String(n).padStart(2, '0');
    return (d > 0 ? `${d}일 ` : '') + `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

function _rkStartCountdown(seconds) {
    if (rankingCountdownTimer) clearInterval(rankingCountdownTimer);
    rankingRemainingSeconds = Number(seconds) || 0;
    const el = document.getElementById('rk-remaining');
    const rawEl = document.getElementById('rk-remaining-raw');
    if (rawEl) rawEl.textContent = `remainingSeconds: ${seconds ?? '-'}`;
    const tick = () => {
        if (!el) return;
        el.textContent = _rkFormatDuration(rankingRemainingSeconds);
        if (rankingRemainingSeconds <= 0) {
            clearInterval(rankingCountdownTimer);
            rankingCountdownTimer = null;
            return;
        }
        rankingRemainingSeconds--;
    };
    tick();
    rankingCountdownTimer = setInterval(tick, 1000);
}

function _rkStopCountdown() {
    if (rankingCountdownTimer) {
        clearInterval(rankingCountdownTimer);
        rankingCountdownTimer = null;
    }
}

function changeRankingPage(page) {
    loadRankingData(page);
}

// 순위 → 상위 몇 % 인지 (전체 인원 수를 알 때만 표시)
function _rkPercentOf(rank) {
    if (rankingTotalCount === null || !Number.isFinite(rank) || rank <= 0) return null;
    return Math.min(100, (rank / rankingTotalCount) * 100);
}

function _rkFormatPercent(pct) {
    if (pct === null) return '';
    if (pct > 0 && pct < 0.01) return '<0.01';        // 0 은 그대로 0 으로
    if (pct < 100 && pct >= 99.95) return '>99.9';    // 전원이 아닌데 100% 로 반올림되는 것 방지
    return pct < 1 ? pct.toFixed(2) : pct.toFixed(1);
}

function _rkPercentBadge(rank) {
    const pct = _rkPercentOf(rank);
    if (pct === null) return '';
    return `<p class="text-[10px] text-indigo-500 font-bold mt-0.5">상위 ${_rkFormatPercent(pct)}%</p>`;
}

// 상위 N% 에 해당하는 순위로 이동
async function jumpToTopPercent(percentArg) {
    const inputEl = document.getElementById('rk-percent');
    const resultEl = document.getElementById('rk-percent-result');
    const btn = document.getElementById('rk-percent-btn');

    const pct = percentArg !== undefined ? percentArg : parseFloat(inputEl.value);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        showToast('상위 % 는 0 초과 100 이하로 입력해 주세요.', 'error');
        return;
    }
    if (percentArg !== undefined) inputEl.value = pct;

    const inp = _rkReadInputs();
    btn.disabled = true;
    resultEl.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>전체 인원 확인 중...';

    try {
        const total = await _rkEnsureTotalCount(inp);
        if (total === null || total <= 0) throw new Error('전체 인원 수를 확인할 수 없습니다.');

        const targetRank = Math.max(1, Math.ceil(total * pct / 100));
        const targetPage = Math.ceil(targetRank / inp.size);

        rankingHighlightRank = targetRank;
        await loadRankingData(targetPage);

        resultEl.innerHTML = `<span class="text-indigo-600 font-bold">상위 ${pct}%</span> = <span class="font-mono font-bold">${targetRank.toLocaleString()}위</span>
            <span class="text-slate-400">/ 전체 ${total.toLocaleString()}명 · ${targetPage.toLocaleString()}페이지</span>`;
    } catch (e) {
        resultEl.innerHTML = `<span class="text-red-500">${_rkEsc(e.message)}</span>`;
    } finally {
        btn.disabled = false;
    }
}

const RANKING_SCORE_OPS = {
    gte: { label: '이상', symbol: '≥', top: true,  cmp: (s, n) => s >= n },
    gt:  { label: '초과', symbol: '>', top: true,  cmp: (s, n) => s >  n },
    lte: { label: '이하', symbol: '≤', top: false, cmp: (s, n) => s >  n }, // 여집합: 초과 인원을 빼서 계산
    lt:  { label: '미만', symbol: '<', top: false, cmp: (s, n) => s >= n },
};

// N점 이상/초과/이하/미만 인원 수와 전체 대비 비율 검색
async function searchByScore() {
    const valueEl = document.getElementById('rk-score-value');
    const opKey = document.getElementById('rk-score-op').value;
    const resultEl = document.getElementById('rk-score-result');
    const btn = document.getElementById('rk-score-btn');

    const score = parseFloat(valueEl.value);
    if (!Number.isFinite(score)) {
        showToast('점수를 입력해 주세요.', 'error');
        return;
    }
    const op = RANKING_SCORE_OPS[opKey] ?? RANKING_SCORE_OPS.gte;

    const inp = _rkReadInputs();
    btn.disabled = true;
    rankingProbeCount = 0;
    const setProgress = () => {
        resultEl.innerHTML = `<i class="fas fa-spinner fa-spin mr-1"></i>랭킹 탐색 중... (${rankingProbeCount}회 조회)`;
    };
    setProgress();

    try {
        const total = await _rkEnsureTotalCount(inp);
        if (total === null || total <= 0) throw new Error('전체 인원 수를 확인할 수 없습니다.');

        // 점수 내림차순이므로 "상위 몇 명까지가 조건을 만족하는가" 를 찾으면 된다
        const topCount = await _rkCountTopWhere(inp, total, s => op.cmp(s, score), setProgress);
        const count = op.top ? topCount : total - topCount;

        // 조건을 만족하는 구간의 경계 순위 (이상/초과는 마지막, 이하/미만은 첫 번째)
        const boundaryRank = count === 0 ? null : (op.top ? topCount : topCount + 1);
        const pct = (count / total) * 100;

        resultEl.innerHTML = `
            <span class="font-mono font-bold text-slate-700">${score.toLocaleString()}점 ${op.label}(${op.symbol})</span>
            <span class="mx-1 text-slate-300">→</span>
            <span class="text-teal-600 font-black">${count.toLocaleString()}명</span>
            <span class="text-slate-400">/ 전체 ${total.toLocaleString()}명 ·</span>
            <span class="text-teal-600 font-bold">${_rkFormatPercent(pct)}%</span>
            ${boundaryRank !== null ? `<button onclick="jumpToRank(${boundaryRank})" class="ml-2 text-[11px] font-bold text-white bg-slate-600 hover:bg-slate-700 px-2 py-1 rounded transition">
                    ${boundaryRank.toLocaleString()}위 보기
                 </button>` : ''}
            <span class="ml-1 text-[10px] text-slate-300">(${rankingProbeCount}회 조회)</span>`;
    } catch (e) {
        resultEl.innerHTML = `<span class="text-red-500">${_rkEsc(e.message)}</span>`;
    } finally {
        btn.disabled = false;
    }
}

// 특정 순위가 있는 페이지로 이동 + 해당 행 강조
async function jumpToRank(rank) {
    const inp = _rkReadInputs();
    rankingHighlightRank = rank;
    await loadRankingData(Math.ceil(rank / inp.size));
}

// 조회 조건 읽기
function _rkReadInputs() {
    return {
        profileId: (document.getElementById('rk-profile-id').value || '').trim() || RANKING_DEFAULT_PROFILE_ID,
        countryCode: document.getElementById('rk-country-code').value || 'ALL',
        schoolId: (document.getElementById('rk-school-id').value || '').trim(),
        size: Number(document.getElementById('rk-size').value) || 10,
    };
}

function _rkBuildUrl(inp, page) {
    const typeCfg = RANKING_TYPES.find(t => t.key === rankingType) ?? RANKING_TYPES[0];
    const params = new URLSearchParams({ countryCode: inp.countryCode, page: String(page), size: String(inp.size) });
    if (inp.schoolId) params.set('schoolId', inp.schoolId);
    return `${getRankingApiBase()}/api/v3/ranking/${typeCfg.path}/profiles/${encodeURIComponent(inp.profileId)}?${params}`;
}

async function _rkRequest(inp, page) {
    const res = await fetch(_rkBuildUrl(inp, page), { headers: _rkHeaders(inp.profileId) });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(json?.status?.code || json?.message || `HTTP ${res.status}`);
    if (json?.status?.code && json.status.code !== 'SUCCESS') throw new Error(json.status.code);
    return json;
}

// 랭킹 집합을 결정하는 조건 (페이지 크기는 무관)
function _rkScopeKey(inp) {
    return [getRankingApiBase(), rankingType, inp.countryCode, inp.schoolId].join('|');
}

// 전체 인원 수: size=1 로 조회하면 totalPages 가 곧 전체 인원 수 (1회 조회, 이후 캐시)
async function _rkEnsureTotalCount(inp) {
    const key = _rkScopeKey(inp);
    if (rankingTotalKey === key && rankingTotalCount !== null) return rankingTotalCount;

    const json = await _rkRequest({ ...inp, size: 1 }, 1);
    const total = Number(json?.data?.totalPages) || 0;
    if (total <= 0) return null;

    rankingTotalCount = total;
    rankingTotalKey = key;
    return rankingTotalCount;
}

// 특정 순위의 점수 (size=1 이면 page 번호가 곧 순위) — 조회 결과는 캐시
async function _rkScoreAt(inp, rank) {
    const cacheKey = `${_rkScopeKey(inp)}|${rank}`;
    if (rankingScoreCache.has(cacheKey)) return rankingScoreCache.get(cacheKey);

    const json = await _rkRequest({ ...inp, size: 1 }, rank);
    const row = json?.data?.rankings?.[0];
    const score = row ? Number(row.score) : NaN;
    rankingScoreCache.set(cacheKey, score);
    rankingProbeCount++;
    return score;
}

// 점수 내림차순이라는 성질을 이용해, 조건을 만족하는 상위 인원 수를 이분 탐색으로 구한다
async function _rkCountTopWhere(inp, total, cmp, onProgress) {
    if (!cmp(await _rkScoreAt(inp, 1))) return 0;      // 1위도 조건 밖이면 0명
    if (cmp(await _rkScoreAt(inp, total))) return total; // 꼴찌도 조건 안이면 전원

    let lo = 1, hi = total;   // cmp(lo)=true, cmp(hi)=false 를 유지
    while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (cmp(await _rkScoreAt(inp, mid))) lo = mid; else hi = mid;
        if (onProgress) onProgress();
    }
    return lo;
}

async function loadRankingData(page) {
    const profileIdEl = document.getElementById('rk-profile-id');
    if (!profileIdEl) return;

    const inp = _rkReadInputs();
    rankingCurrentPage = page || rankingCurrentPage || 1;

    // 조회 조건이 바뀌면 전체 인원 / 점수 캐시와 검색 결과 무효화
    if (rankingTotalKey !== _rkScopeKey(inp)) {
        rankingTotalKey = null;
        rankingTotalCount = null;
        rankingHighlightRank = null;
        rankingScoreCache.clear();
        ['rk-percent-result', 'rk-score-result'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
    }

    const urlEl = document.getElementById('rk-request-url');
    if (urlEl) urlEl.textContent = `GET ${_rkBuildUrl(inp, rankingCurrentPage)}`;

    const loadingEl = document.getElementById('rk-loading');
    const contentEl = document.getElementById('rk-content');
    const errorEl = document.getElementById('rk-error');
    loadingEl.classList.remove('hidden');
    errorEl.classList.add('hidden');
    _rkStopCountdown();

    const seq = ++rankingLoadSeq;
    try {
        const json = await _rkRequest(inp, rankingCurrentPage);
        if (seq !== rankingLoadSeq) return; // 더 최근 요청이 있으면 무시

        rankingData = json?.data ?? null;
        rankingLastArgs = [rankingData, json?.maintenance, inp.size];
        loadingEl.classList.add('hidden');
        contentEl.classList.remove('hidden');
        renderRankingData(...rankingLastArgs);

        // 전체 인원 수는 백그라운드로 확보 후 퍼센트 표시 갱신
        _rkEnsureTotalCount(inp)
            .then(total => { if (total !== null && seq === rankingLoadSeq) rerenderRanking(); })
            .catch(() => {});
    } catch (e) {
        if (seq !== rankingLoadSeq) return;
        loadingEl.classList.add('hidden');
        contentEl.classList.add('hidden');
        errorEl.classList.remove('hidden');
        // 랭킹 API는 배포된 QA 페이지 도메인만 CORS 허용 → 로컬 실행 시 fetch 자체가 실패
        const localHint = (isLocalEnvironment() && /Failed to fetch|NetworkError/i.test(e.message))
            ? `<p class="text-xs mt-2 text-red-500">로컬(localhost/file) 환경에서는 랭킹 API의 CORS 정책상 호출할 수 없습니다. 배포된 QA 페이지에서 확인해 주세요.</p>`
            : '';
        errorEl.innerHTML = `<i class="fas fa-exclamation-circle mr-2"></i>랭킹 조회 실패: ${_rkEsc(e.message)}${localHint}`;
    }
}

function renderRankingData(data, maintenance, size) {
    if (!data) return;
    const maps = _rkBuildMasterMaps();

    // 국가 코드 셀렉트 갱신 (응답의 countryCodes 반영, 현재 선택값 유지)
    const countrySel = document.getElementById('rk-country-code');
    const codes = Array.isArray(data.countryCodes) ? data.countryCodes : [];
    if (codes.length > 0) {
        const selected = countrySel.value;
        const PINNED = ['KR', 'JP', 'US'];
        const rest = codes.filter(c => c && c !== 'ALL' && !PINNED.includes(c)).sort();
        const options = ['ALL', ...PINNED.filter(c => codes.includes(c)), ...rest];
        countrySel.innerHTML = options.map(c =>
            `<option value="${_rkEsc(c)}"${c === selected ? ' selected' : ''}>${c === 'ALL' ? 'ALL' : `${_rkFlag(c)} ${_rkEsc(c)}`}</option>`
        ).join('');
        if (!options.includes(selected)) countrySel.value = 'ALL';
    }

    // 내 랭킹
    const myRankEl = document.getElementById('rk-my-rank');
    const my = data.myRank;
    myRankEl.innerHTML = my
        ? `<div class="flex flex-wrap items-center gap-4">
               <div class="text-center min-w-[70px]">
                   <p class="text-3xl font-black text-blue-600">${my.rank ?? '-'}</p>
                   <p class="text-[10px] text-slate-400 font-bold uppercase">RANK</p>
                   ${_rkPercentBadge(my.rank)}
               </div>
               <div class="flex-1 min-w-[160px]">
                   <p class="text-lg font-bold text-slate-800">${_rkFlag(my.countryCode)} ${_rkEsc(my.name) || '-'}</p>
                   <p class="text-xs text-slate-500 mt-0.5">${_rkTitleCell(my.titleId, maps.title)}</p>
                   <p class="text-[11px] text-slate-400 mt-1">${RANKING_CHARACTER_NAME[my.friendsAvatarCharacterId] ?? `캐릭터 #${my.friendsAvatarCharacterId ?? '-'}`}</p>
               </div>
               <div class="text-right">
                   <p class="text-2xl font-black text-emerald-600 font-mono">${_rkScore(my.score)}</p>
                   <p class="text-[10px] text-slate-400 font-bold uppercase">SCORE</p>
               </div>
           </div>`
        : `<p class="text-sm text-slate-400 italic">내 랭킹 정보 없음</p>`;

    // 남은 시간
    _rkStartCountdown(data.remainingSeconds);

    // 점검 안내
    const mtEl = document.getElementById('rk-maintenance');
    if (maintenance && (maintenance.title || maintenance.content)) {
        mtEl.classList.remove('hidden');
        mtEl.innerHTML = `<p class="font-bold mb-1"><i class="fas fa-triangle-exclamation mr-2"></i>${_rkEsc(maintenance.title)}</p>
            <p class="text-xs">${_rkEsc(maintenance.content)}</p>
            <p class="text-[10px] mt-1 font-mono">${_rkEsc(maintenance.startAt)} ~ ${_rkEsc(maintenance.endAt)}</p>`;
    } else {
        mtEl.classList.add('hidden');
        mtEl.innerHTML = '';
    }

    // 랭킹 테이블
    const tbody = document.getElementById('rk-tbody');
    const rows = Array.isArray(data.rankings) ? data.rankings : [];
    if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="text-center py-10 text-gray-400">랭킹 데이터 없음</td></tr>`;
    } else {
        const myRankNo = my?.rank;
        tbody.innerHTML = rows.map(r => {
            const isMe = myRankNo !== undefined && r.rank === myRankNo;
            const isTarget = rankingHighlightRank !== null && r.rank === rankingHighlightRank;
            const charName = RANKING_CHARACTER_NAME[r.friendsAvatarCharacterId] ?? `#${r.friendsAvatarCharacterId ?? '-'}`;
            const rowCls = isTarget ? 'bg-indigo-50 ring-2 ring-inset ring-indigo-400' : (isMe ? 'bg-blue-50/60' : 'hover:bg-slate-50/50');
            return `<tr class="${rowCls} transition"${isTarget ? ' id="rk-target-row"' : ''}>
                <td class="px-4 py-2.5 border-b border-gray-100 text-center">
                    ${_rkRankBadge(r.rank)}
                    ${_rkPercentBadge(r.rank)}
                </td>
                <td class="px-4 py-2.5 border-b border-gray-100 text-center">
                    <span class="text-base">${_rkFlag(r.countryCode)}</span>
                    <span class="font-mono text-[10px] text-slate-400 block">${_rkEsc(r.countryCode) || '-'}</span>
                </td>
                <td class="px-4 py-2.5 border-b border-gray-100 break-words">
                    <span class="font-bold text-slate-700">${_rkEsc(r.name) || '-'}</span>
                    ${isMe ? '<span class="ml-1.5 text-[9px] bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded font-black border border-blue-200">나</span>' : ''}
                </td>
                <td class="px-4 py-2.5 border-b border-gray-100 text-center text-xs">${_rkTitleCell(r.titleId, maps.title)}</td>
                <td class="px-4 py-2.5 border-b border-gray-100 text-center text-xs text-slate-600">${_rkEsc(charName)}</td>
                <td class="px-2 py-2.5 border-b border-gray-100 text-center">${_rkItemIcons(r.friendsAvatarItemIds, maps.item)}</td>
                <td class="px-4 py-2.5 border-b border-gray-100 text-center font-mono font-bold text-emerald-600">${_rkScore(r.score)}</td>
            </tr>`;
        }).join('');
    }

    // 페이지네이션 (서버 페이징: totalPages 기준)
    const totalPages = Number(data.totalPages) || 1;
    const pageSize = Number(size) || 10;
    rankingCurrentPage = Number(data.currentPage) || rankingCurrentPage;
    _buildMdPagination('rk-pagination', totalPages * pageSize, rankingCurrentPage, pageSize, 'changeRankingPage');

    // 상위 N% 로 찾은 행이 이 페이지에 있으면 화면에 보이도록 스크롤
    const targetRow = document.getElementById('rk-target-row');
    if (targetRow) targetRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

// ---------------- [오해 안내] 관리 (qa_known_answers) ----------------
// 항목의 '해당 범위'는 AI 가 고를지 말지 판단하는 글이다. 요소와 증상을 좁게 쓰고, 해당하지 않는 경우도 적어 두면 오판이 준다.
// 함수는 1분 동안 목록을 재사용하므로 고친 내용은 최대 1분 뒤부터 반영된다.
let knownAnswersCache = [];

async function openKnownAnswersModal(prefill = null) {
    resetKnownAnswerForm(prefill);
    openModal('knownAnswersModal');
    await loadKnownAnswersList();
}

async function openKnownAnswersFromLog(logId) {
    const log = await findLogById(logId);
    if (!log) return;
    closeModal('detailModal');
    await openKnownAnswersModal({
        scene: log.current_scene || '', popup: log.current_popup || '',
        explanation: log.developer_comment || '', exampleIds: [log.id],
        target: log.user_description ? `예) ${log.user_description}` : '',
    });
}

function resetKnownAnswerForm(prefill = null) {
    const p = prefill || {};
    document.getElementById('ka-id').value = '';
    document.getElementById('ka-title').value = p.title || '';
    document.getElementById('ka-scene').value = p.scene || '';
    document.getElementById('ka-popup').value = p.popup || '';
    document.getElementById('ka-target').value = p.target || '';
    document.getElementById('ka-explanation').value = p.explanation || '';
    document.getElementById('ka-example-ids').value = (p.exampleIds || []).join(', ');
    document.getElementById('ka-form-title').innerText = '새 안내 추가';
    document.getElementById('ka-save-btn').innerText = '추가';
}

async function loadKnownAnswersList() {
    const list = document.getElementById('ka-list');
    list.innerHTML = '<p class="text-sm text-slate-400 text-center py-6"><i class="fas fa-spinner fa-spin mr-1"></i> 불러오는 중…</p>';
    const [{ data, error }, { data: hits }] = await Promise.all([
        supabaseClient.from('qa_known_answers').select('*').order('created_at', { ascending: true }),
        supabaseClient.from('qa_known_hits').select('known_id,decision').limit(5000),
    ]);
    if (error) {
        list.innerHTML = `<p class="text-sm text-red-500 text-center py-6">불러오지 못했어요: ${escapeHtml(error.message)}<br>supabase/sql/qa_known_answers_setup.sql 을 먼저 실행해야 해요.</p>`;
        return;
    }
    knownAnswersCache = data || [];
    const counts = new Map();
    (hits || []).forEach(h => {
        const c = counts.get(h.known_id) || { resolved: 0, sent: 0 };
        c[h.decision] = (c[h.decision] || 0) + 1;
        counts.set(h.known_id, c);
    });
    if (knownAnswersCache.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-400 italic text-center py-6">아직 등록한 안내가 없어요.</p>';
        return;
    }
    list.innerHTML = knownAnswersCache.map(k => {
        const c = counts.get(k.id) || { resolved: 0, sent: 0 };
        const where = [k.scene, k.popup && '팝업 ' + k.popup].filter(Boolean).join(' / ') || '모든 화면';
        return `
        <div class="p-4 rounded-xl border ${k.active ? 'bg-white border-slate-200' : 'bg-slate-100 border-slate-200 opacity-60'}">
            <div class="flex justify-between items-start gap-2 mb-1">
                <span class="text-sm font-bold text-slate-800">${escapeHtml(k.title)}</span>
                <span class="text-xs text-slate-500 flex-shrink-0" title="해결됐어요 / 그래도 올림">해결 ${c.resolved} · 그래도 ${c.sent}</span>
            </div>
            <div class="text-xs text-slate-400 mb-2">${escapeHtml(where)}${k.active ? '' : ' · 꺼짐'}</div>
            <p class="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap">${escapeHtml(k.explanation)}</p>
            <div class="flex gap-2 mt-3">
                <button type="button" onclick="editKnownAnswer('${k.id}')" class="text-xs font-bold px-3 py-1.5 rounded-lg bg-slate-200 text-slate-700 hover:bg-slate-300">수정</button>
                <button type="button" onclick="toggleKnownAnswer('${k.id}', ${!k.active})" class="text-xs font-bold px-3 py-1.5 rounded-lg ${k.active ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-green-50 text-green-700 hover:bg-green-100'}">${k.active ? '끄기' : '켜기'}</button>
            </div>
        </div>`;
    }).join('');
}

function editKnownAnswer(id) {
    const k = knownAnswersCache.find(x => x.id === id);
    if (!k) return;
    document.getElementById('ka-id').value = k.id;
    document.getElementById('ka-title').value = k.title || '';
    document.getElementById('ka-scene').value = k.scene || '';
    document.getElementById('ka-popup').value = k.popup || '';
    document.getElementById('ka-target').value = k.target || '';
    document.getElementById('ka-explanation').value = k.explanation || '';
    document.getElementById('ka-example-ids').value = (k.example_ids || []).join(', ');
    document.getElementById('ka-form-title').innerText = '안내 수정';
    document.getElementById('ka-save-btn').innerText = '저장';
}

async function saveKnownAnswer() {
    const id = document.getElementById('ka-id').value;
    const row = {
        title: document.getElementById('ka-title').value.trim(),
        scene: document.getElementById('ka-scene').value.trim() || null,
        popup: document.getElementById('ka-popup').value.trim() || null,
        target: document.getElementById('ka-target').value.trim(),
        explanation: document.getElementById('ka-explanation').value.trim(),
        example_ids: document.getElementById('ka-example-ids').value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean),
        updated_at: new Date().toISOString(),
    };
    if (!row.title || !row.target || !row.explanation) return alert('이름, 해당 범위, 설명을 채워 주세요.');
    if (!row.scene && !row.popup && !confirm('씬·팝업이 비어 있으면 모든 화면의 검수에 이 안내를 판정해요. 이대로 저장할까요?')) return;
    const btn = document.getElementById('ka-save-btn');
    btn.disabled = true;
    let error;
    if (id) {
        ({ error } = await supabaseClient.from('qa_known_answers').update(row).eq('id', id));
    } else {
        row.created_by = localStorage.getItem('last_qa_author') || null;
        ({ error } = await supabaseClient.from('qa_known_answers').insert([row]));
    }
    btn.disabled = false;
    if (error) return alert('저장 실패: ' + error.message);
    showToast(id ? '안내를 고쳤어요. 1분 안에 반영돼요.' : '안내를 추가했어요. 1분 안에 반영돼요.');
    resetKnownAnswerForm();
    await loadKnownAnswersList();
}

async function toggleKnownAnswer(id, active) {
    const { error } = await supabaseClient.from('qa_known_answers').update({ active, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) return alert('실패: ' + error.message);
    await loadKnownAnswersList();
}
