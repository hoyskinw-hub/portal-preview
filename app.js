import { createClient } from './vendor/supabase.js';   // 외부 CDN 대신 사이트에 둔 사본 (보안: 공급망)
import { marked } from './vendor/marked.js';
import DOMPurify from './vendor/purify.js';
import { renderWorkbook, renderPdfThumb, loadPdfBytes, pdfTextItems } from './viewer.js?v=a744490';

const cfg = window.PORTAL_CONFIG || {};

// 로그인 유지: 체크하면 브라우저를 닫아도 유지(localStorage), 아니면 창 닫으면 로그아웃(sessionStorage)
const KEEP_KEY = 'portal_keep_login', SAVED_ID_KEY = 'portal_saved_id';
const safeLS = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
                 set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
                 del: (k) => { try { localStorage.removeItem(k); } catch {} } };
const authStore = () => (safeLS.get(KEEP_KEY) === '0' ? sessionStorage : localStorage);
const authStorage = {
  getItem: (k) => { try { return authStore().getItem(k); } catch { return null; } },
  setItem: (k, v) => { try { authStore().setItem(k, v); } catch {} },
  removeItem: (k) => { try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch {} },
};
const sb = createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: { storage: authStorage, persistSession: true } });
const BUCKET = 'agency-files';
const KIND = { notice: '공지', file: '자료', question: '문의' };
const app = document.getElementById('app');
document.title = cfg.SITE_TITLE || document.title;

let me = null;            // 내 profile
let agencies = [];        // 관리자: 전체 / 대리점: 자기 것
let menuOff = new Set();  // 대리점: 본사가 꺼 둔 메뉴 (agency_menus)
// 본사가 대리점별로 켜고 끌 수 있는 메뉴 (홈은 항상 보임)
const MENU_DEFS = [['notices', '공지사항'], ['library', '자료실'], ['faq', 'FAQ'], ['board', '1:1 문의'], ['contracts', '전자계약', '대표자만'], ['myagency', '직원 관리', '대표자만']];
const menuOn = (k) => isAdmin() || !menuOff.has(k);
const ST0 = { tab: 'home', agency: null, filter: 'all', postId: null, compose: false,
             q: '', gq: '', obId: null, obEdit: null, obFilter: 'active', faqCat: '전체', faqQ: '', faqOpen: null, noticeId: null, noticeEdit: null, libCat: null, libPage: null, libEdit: null, libQ: '', libProd: null, ctId: null, ctEdit: null, ctFilter: null, isQ: '', isCat: '전체', isType: '', isSt: '', isSort: 'recent', isOpen: null, nvTab: 'feature', nvQ: '', nvCat: '전체', nvOpen: null };
const st = { ...ST0 };
// 로그인/로그아웃 때 보던 화면을 모두 지우고 첫 화면(공지사항)부터
function resetAll() { Object.assign(st, ST0); booted = false; me = null; libOpen.clear(); window.scrollTo(0, 0); }

marked.setOptions({ gfm: true, breaks: true });
function md(src) {
  const div = document.createElement('div');
  div.innerHTML = DOMPurify.sanitize(marked.parse(src || ''));
  div.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
  div.querySelectorAll('input[type=checkbox]').forEach((c) => c.setAttribute('disabled', ''));
  return div.innerHTML;
}
// 검색어 정리 (PostgREST 필터 문법을 깨는 문자 제거)
const cleanQ = (q) => (q || '').replace(/[,()%*"\\:]/g, ' ').trim().slice(0, 50);
const isNew = (d) => Date.now() - new Date(d).getTime() < 3 * 864e5;
const todayStr = () => new Date().toLocaleDateString('sv-SE');
// 중요 공지: 고정 기한이 지나면 일반 공지로
const pinActive = (n) => !!n.pinned && (!n.pin_until || n.pin_until >= todayStr());
const pinLabel = (n) => n.pin_until ? ` · ~${Number(n.pin_until.slice(5, 7))}/${Number(n.pin_until.slice(8, 10))}` : '';
const sortNotices = (list) => list.sort((a, b) => (pinActive(b) - pinActive(a)) || b.created_at.localeCompare(a.created_at));

// ---------------- 유틸 ----------------
// 검색어를 DB 필터 문법에 넣기 전에 특수문자(쉼표·괄호 등)를 공백으로 — 필터 조작 방지
const pgq = (s) => String(s || '').replace(/[,()*%\\:."']/g, ' ').trim().slice(0, 60);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (d) => { if (!d) return '-'; const t = new Date(d); const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}.${p(t.getMonth() + 1)}.${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`; };
const fmtSize = (b) => b == null ? '' : b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(0)}KB` : `${(b / 1048576).toFixed(1)}MB`;
// isAdmin(): 본사 측(총관리자 + 본사 담당자) / isSuper(): 총관리자만
const isAdmin = () => me?.role === 'admin' || me?.role === 'manager';
const isSuper = () => me?.role === 'admin';
const isManager = () => me?.role === 'manager';
const isProspect = () => me?.role === 'prospect';
const isOwner = () => !isAdmin() && me?.agency_role === 'owner';
// 대표자만 보는 메뉴 (계약 메뉴를 만들면 'contracts'도 여기에 포함되어 있어 자동으로 대표자 전용)
const OWNER_ONLY = new Set(['myagency', 'contracts']);   // 정산·지급은 직원도 (12/10 사용자 결정, v43)
const ROLE_LABEL = { owner: '대표자', staff: '직원' };
const agencyName = (code) => agencies.find((a) => a.code === code)?.name || code;
let toastTimer;
function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ''), 3200);
}
function fail(e) { console.error(e); toast(e?.message || String(e), true); }
const form = (el) => Object.fromEntries(new FormData(el).entries());
const KOR_ERR = {
  'Invalid login credentials': '이메일 또는 비밀번호가 올바르지 않습니다.',
  'Email not confirmed': '메일 인증이 아직 안 됐습니다. 받은 메일함에서 인증 링크를 눌러주세요.',
  'User already registered': '이미 가입된 이메일입니다. 승인되지 않은 신청이었다면 그 메일·비밀번호로 로그인해서 [다시 신청]할 수 있습니다. 비밀번호가 기억나지 않으면 [비밀번호를 잊으셨나요?]를 눌러 주세요.',
};
const kor = (m) => KOR_ERR[m] || m;

// ---------------- 시작 ----------------
if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes('YOUR-PROJECT')) {
  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>설정 필요</h1>
  <p class="sub">site/config.js 에 Supabase 주소와 anon 키를 넣어주세요.</p></div></div>`;
} else {
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') return renderReset();
    // 탭을 다시 열 때 오는 SIGNED_IN 은 무시 (작성 중인 글이 날아가지 않게)
    if (event === 'SIGNED_IN' && me && session?.user?.id === me.id) return;
    if (event === 'SIGNED_OUT' || event === 'SIGNED_IN') resetAll();
    if (['SIGNED_IN', 'SIGNED_OUT', 'INITIAL_SESSION', 'USER_UPDATED'].includes(event)) setTimeout(boot, 0);
  });
}

// 로그아웃: 서버 응답이 늦거나 막혀도(일부 앱 내 브라우저) 저장된 로그인 정보를 지우고 확실히 로그인 화면으로
async function logout() {
  const btn = document.querySelector('#logout'); if (btn) { btn.disabled = true; btn.textContent = '로그아웃 중…'; }
  try { if (me) sessionStorage.removeItem(`portal_brief_${me.id}`); } catch {}
  try { await Promise.race([sb.auth.signOut({ scope: 'local' }), new Promise((r) => setTimeout(r, 3000))]); } catch {}
  for (const store of [localStorage, sessionStorage]) {
    try { Object.keys(store).filter((k) => k.startsWith('sb-') && k.includes('auth-token')).forEach((k) => store.removeItem(k)); } catch {}
  }
  location.replace(location.pathname);
}

const PRIVACY_VER = '2026-12-01';
const PRIVACY_HTML = `<div class="pv-terms"><b>개인정보 수집·이용 동의 (필수)</b>
  <table><tr><th>수집 항목</th><td>대리점명, 대리점 코드, 담당자명, 연락처, 이메일, 비밀번호(암호화 저장), 접속 기록(접속 일시, 전자계약 날인 시 IP)</td></tr>
  <tr><th>이용 목적</th><td>가입 확인·승인, 본인 식별, 공지·자료 제공, 1:1 문의 응대, 정산·지급 자료 전달, 전자계약 체결과 이력 관리</td></tr>
  <tr><th>보유 기간</th><td>탈퇴(계정 삭제) 시까지. 단, 관련 법령에서 보존을 정한 기록은 그 기간 동안 보관</td></tr></table>
  <p>동의를 거부할 수 있으나, 거부하면 파트너센터를 이용할 수 없습니다. 개인정보 처리자: (주)한국정보통신</p></div>`;
// 기존 가입자: 동의 기록이 없으면 한 번 동의를 받음
async function ensurePrivacy(user) {
  if (user?.user_metadata?.privacy_agreed_at) return true;
  return new Promise((resolve) => {
    const w = document.createElement('div'); w.className = 'modal-bg';
    w.innerHTML = `<div class="modal card" role="dialog" aria-modal="true"><h3>개인정보 수집·이용 동의</h3>
      <p class="hint">파트너센터를 계속 이용하려면 아래 내용에 동의해 주세요.</p>${PRIVACY_HTML}
      <label class="pe-chk"><input type="checkbox" id="pvOk"> 위 내용을 확인했고 동의합니다</label>
      <div class="modal-btns"><button type="button" class="btn ghost" id="pvNo">동의하지 않음 (로그아웃)</button><button type="button" class="btn primary" id="pvYes" disabled>동의하고 계속</button></div></div>`;
    document.body.appendChild(w);
    const ok = w.querySelector('#pvOk'), yes = w.querySelector('#pvYes');
    ok.onchange = () => { yes.disabled = !ok.checked; };
    w.querySelector('#pvNo').onclick = () => { w.remove(); logout(); resolve(false); };
    yes.onclick = async () => {
      yes.disabled = true;
      const { error } = await sb.auth.updateUser({ data: { privacy_agreed_at: new Date().toISOString(), privacy_ver: PRIVACY_VER } });
      if (error) { yes.disabled = false; return fail(error); }
      w.remove(); resolve(true);
    };
  });
}

let booted = false, hqBound = false, hqOutside = () => {};
const salesToken = new URLSearchParams(location.search).get('sales');
let salesName = '';
async function resolveSales() {
  if (salesToken === null) return;
  if (/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(salesToken)) {
    const { data, error } = await sb.rpc('sales_link_name', { p_token: salesToken });
    if (!error && data) { salesName = data; return; }
  }
  throw new Error('가입 링크를 확인할 수 없습니다. 담당자에게 새 링크를 요청하세요.');
}
function salesHint() {
  return salesName ? '영업담당자 · ' + esc(salesName) : '담당자 배정 대기 · 가입 후 서류 작성은 가능하며, 배정 후 제출할 수 있습니다.';
}
async function shareSales(rotate = false) {
  if (rotate && !confirm('기존 링크와 QR코드가 중지됩니다. 새로 발급할까요?')) return;
  const {data, error} = await sb.rpc('sales_link', {p_rotate:rotate});
  if (error || !data) return fail(error || new Error('가입 링크를 발급할 수 없습니다.'));
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('sales', data);
  const wrap = modal('내 신규 대리점 가입 링크', `<p class="hint">${esc(me.contact_name)} 담당으로 자동 연결됩니다.</p>
    <input aria-label="전용 가입 주소" readonly style="width:100%" value="${esc(url.href)}">
    <canvas aria-label="가입 QR코드" style="display:block;width:210px;max-width:100%;margin:auto"></canvas>
    <div class="bar"><button type="button" class="btn small" id="qrSave" disabled>QR 저장</button>
    <button type="button" class="link" id="qrRenew">링크 재발급</button></div>`, async () => {
      try { await navigator.clipboard.writeText(url.href); toast('가입 주소를 복사했습니다.'); }
      catch { wrap.querySelector('input').select(); throw new Error('선택된 주소를 직접 복사하세요.'); }
    }, '주소 복사');
  wrap.querySelector('#qrRenew').onclick = () => { wrap.remove(); shareSales(true).catch(fail); };
  try {
    const {default: QR} = await import('./vendor/sales-qr.js');
    const qr = new QR(-1, 1); qr.addData(url.href); qr.make();
    const canvas = wrap.querySelector('canvas'), n = qr.getModuleCount(), ctx = canvas.getContext('2d');
    canvas.width = canvas.height = (n + 8) * 10;
    ctx.fillStyle = 'white'; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle = 'black';
    for (let y=0;y<n;y++) for (let x=0;x<n;x++) if (qr.isDark(y,x)) ctx.fillRect((x+4)*10,(y+4)*10,10,10);
    const save = wrap.querySelector('#qrSave'); save.disabled = false;
    save.onclick = () => { const a=document.createElement('a'); a.download='가입안내.png'; a.href=canvas.toDataURL(); a.click(); };
  } catch { toast('QR 생성에 실패했습니다. 주소 복사를 이용하세요.', true); }
}

async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) {
    me = null;
    try { await resolveSales(); } catch (e) { renderAuth('login'); return fail(e); }
    return renderAuth(salesName ? 'signup' : 'login');
  }
  const { data, error } = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error) return fail(error);
  me = data;
  if (!me) return renderWait('계정 정보를 찾을 수 없습니다. 관리자에게 문의해주세요.');
  if (me.status === 'pending') return renderWait(me.requested_role === 'prospect'
    ? '신규 대리점 가입 신청이 접수됐습니다. 본사 승인 후 대리점 개설 서류를 작성할 수 있습니다.'
    : '가입 신청이 접수됐습니다. 담당자 승인 후 이용하실 수 있습니다.');
  if (me.status === 'rejected') {
    try { await resolveSales(); } catch (e) { fail(e); }
    return renderReapply();
  }
  if (INVITE_LANDING && new URLSearchParams(location.search).get('invite') === '1') return renderWelcome();   // 초대 링크로 처음 들어옴
  if (!isAdmin() && !(await ensurePrivacy(session.user))) return;
  const { data: ag } = await sb.from('agencies').select('*').order('code', { ascending: true });
  agencies = (ag || []).sort((a, b) => Number(a.code) - Number(b.code) || a.code.localeCompare(b.code));
  if (!isAdmin()) st.agency = me.agency_code;
  else if (!st.agency) st.agency = agencies[0]?.code || null;
  if (!booted) { st.tab = 'home'; booted = true; applyGo(); }
  render();
  if (isAdmin()) pushRefresh();
}

// 알림을 눌러 들어왔을 때 (?go=…) 해당 화면으로 — 본사 계정만
function applyGo() {
  const q = new URLSearchParams(location.search), go = q.get('go');
  if (!go) return;
  history.replaceState(history.state, '', location.pathname);
  if (!isAdmin()) return;
  const n = (k) => Number(q.get(k)) || null;
  if (go === 'users') st.tab = 'users';
  else if (go === 'post' && n('post')) Object.assign(st, { tab: 'inbox', agency: q.get('ag') || st.agency, postId: n('post') });
  else if (go === 'onboarding') Object.assign(st, { tab: 'onboarding', obId: n('ob') });
  else if (go === 'contracts') Object.assign(st, { tab: 'contracts', ctId: n('ct') });
}

// ---------------- 휴대폰 푸시 알림 (본사 계정) ----------------
const PUSH_FN = `${cfg.SUPABASE_URL}/functions/v1/push`;
const pushOk = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let pushState = 'unknown';   // on | off | blocked | unsupported
async function pushSub() {
  if (!pushOk()) return null;
  const reg = await navigator.serviceWorker.getRegistration('./'); if (!reg) return null;
  return reg.pushManager.getSubscription();
}
async function pushRefresh() {
  try {
    if (!pushOk()) pushState = 'unsupported';
    else if (Notification.permission === 'denied') pushState = 'blocked';
    else {
      const sub = await pushSub();
      if (sub) {   // 이 기기 구독이 DB에도 있는지 (다른 계정으로 바뀐 경우 등)
        const { data } = await sb.from('push_subs').select('id').eq('endpoint', sub.endpoint).maybeSingle();
        pushState = data ? 'on' : 'off';
      } else pushState = 'off';
    }
  } catch { pushState = 'off'; }
  const b = document.querySelector('#bell'); if (b) { b.classList.toggle('on', pushState === 'on'); b.title = pushState === 'on' ? '알림 받는 중 (이 기기)' : '이 기기에서 알림 받기'; }
}
const b64u = (s) => { const p = '='.repeat((4 - s.length % 4) % 4), b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
async function pushEnable() {
  if (isIOS() && !isStandalone()) throw new Error('아이폰은 먼저 Safari 공유 버튼(□↑) → [홈 화면에 추가]로 파트너센터를 설치한 뒤, 홈 화면 아이콘으로 열어서 알림을 켜 주세요.');
  if (!pushOk()) throw new Error('이 브라우저는 푸시 알림을 지원하지 않습니다. 휴대폰은 Chrome(안드로이드) 또는 홈 화면에 추가한 Safari(아이폰)를 쓰세요.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('알림 권한이 허용되지 않았습니다. 브라우저 설정 › 사이트 설정 › 알림에서 이 사이트를 허용해 주세요.');
  const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
  await navigator.serviceWorker.ready;
  const r = await fetch(PUSH_FN); const { publicKey, error } = await r.json();
  if (!publicKey) throw new Error(`알림 서버 준비가 안 됐습니다${error ? `: ${error}` : ''}`);
  let sub = await reg.pushManager.getSubscription();
  if (sub && b64u(publicKey).toString() !== new Uint8Array(sub.options.applicationServerKey || []).toString()) { await sub.unsubscribe(); sub = null; }
  sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(publicKey) });
  const { error: e } = await sb.from('push_subs').upsert({ endpoint: sub.endpoint, sub: sub.toJSON(), site: location.origin + location.pathname, ua: navigator.userAgent.slice(0, 200) }, { onConflict: 'endpoint' });
  if (e) throw (/push_subs/.test(e.message) ? new Error('데이터베이스 변경(v25)이 필요합니다.') : e);
}
async function pushDisable() {
  const sub = await pushSub(); if (!sub) return;
  await sb.from('push_subs').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe();
}
async function pushTest() {
  const { data: { session } } = await sb.auth.getSession();
  const r = await fetch(PUSH_FN, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session?.access_token || ''}` }, body: JSON.stringify({ kind: 'test' }) });
  const j = await r.json(); if (!r.ok || j.error) throw new Error(j.error || '시험 알림 실패');
  return j;
}
function pushPanel() {
  const on = pushState === 'on';
  const box = modal('휴대폰 알림', `<p class="hint">새 가입 신청, 대리점의 1:1 문의·답글, 개설 신청 제출, 전자계약 날인·수정 요청이 오면 <b>이 기기</b>로 알림이 옵니다.${isSuper() ? '' : ' 본사 담당자는 맡은 대리점 알림만 받습니다.'} 대리점에는 알림이 가지 않습니다.</p>
    <div class="push-st ${on ? 'on' : ''}">${on ? '이 기기에서 알림을 받고 있습니다.' : pushState === 'blocked' ? '이 기기에서 알림이 차단되어 있습니다. 브라우저 설정 › 사이트 설정 › 알림에서 허용한 뒤 다시 켜 주세요.' : pushState === 'unsupported' ? '이 브라우저는 알림을 지원하지 않습니다.' : '이 기기에서는 아직 알림을 받지 않습니다.'}</div>
    ${isIOS() && !isStandalone() ? '<p class="hint">아이폰: Safari 공유 버튼(□↑) → <b>홈 화면에 추가</b> → 홈 화면의 파트너센터 아이콘으로 열고 여기서 켜 주세요.</p>' : '<p class="hint">휴대폰은 Chrome 메뉴(⋮) → <b>홈 화면에 추가</b>(앱 설치)를 해 두면 앱처럼 열리고 알림도 잘 옵니다.</p>'}
    <div class="push-btns">${on ? '<button type="button" class="btn" data-pt>시험 알림 보내기</button><button type="button" class="btn danger" data-poff>이 기기 알림 끄기</button>' : '<button type="button" class="btn primary" data-pon>이 기기에서 알림 받기</button>'}</div>`, async () => {}, '닫기');
  const run = (sel, fn) => { const b = box.querySelector(sel); if (b) b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { fail(e); } b.disabled = false; }; };
  run('[data-pon]', async () => { await pushEnable(); await pushRefresh(); toast('이 기기에서 알림을 받습니다. 시험 알림을 보냅니다.'); await pushTest().catch(() => {}); box.remove(); pushPanel(); });
  run('[data-poff]', async () => { await pushDisable(); await pushRefresh(); toast('이 기기 알림을 껐습니다.'); box.remove(); pushPanel(); });
  run('[data-pt]', async () => { const r = await pushTest(); toast(r.sent ? '시험 알림을 보냈습니다. 잠시 뒤 도착합니다.' : '보낼 기기가 없습니다. 알림을 다시 켜 주세요.', !r.sent); });
  box.querySelector('.modal-btns [data-x]')?.remove();
}

// ---------------- 로그인/가입 ----------------
function renderAuth(mode) {
  const title = esc(cfg.SITE_TITLE || '대리점 포털');
  const sub = esc(cfg.SITE_SUBTITLE || '');
  let body = '';
  if (mode === 'login') body = `
    <form id="f">
      <label class="field"><span>이메일</span><input type="email" name="email" required autocomplete="email" value="${esc(safeLS.get(SAVED_ID_KEY) || '')}"></label>
      <label class="field"><span>비밀번호</span><input type="password" name="password" required autocomplete="current-password"></label>
      <div class="login-opts">
        <label><input type="checkbox" name="save_id" ${safeLS.get(SAVED_ID_KEY) ? 'checked' : ''}> 아이디 저장</label>
        <label><input type="checkbox" name="keep" ${safeLS.get(KEEP_KEY) !== '0' ? 'checked' : ''}> 로그인 유지</label>
      </div>
      <button class="btn primary block">로그인</button>
    </form>
    <div class="switch">처음이신가요?<a href="#" data-m="signup">가입 신청</a></div>
    <div class="switch"><a href="#" data-m="forgot">비밀번호를 잊으셨나요?</a></div>`;
  if (mode === 'signup') body = `
    <form id="f">
      <div class="field"><span>구분</span>
        <div class="seg"><label><input type="radio" name="requested_role" value="owner"> 대표자</label><label><input type="radio" name="requested_role" value="staff" checked> 직원</label><label><input type="radio" name="requested_role" value="prospect"> 신규 대리점</label></div>
        <small class="muted seg-hint">직원은 대리점 대표자가 가입을 승인합니다.</small>
        <small class="muted" style="display:block;font-size:12px;margin-top:2px">본사 직원은 총관리자에게 초대 메일을 요청하세요.</small>
        <p class="rq-legend"><em class="rq req">필수</em> 꼭 입력 · <em class="rq opt">선택</em> 비워도 됨</p></div>
      <div class="row2">
        <label class="field"><span>대리점명</span><input type="text" name="requested_name" required></label>
        <label class="field"><span>대리점 코드 <small class="code-req"></small></span><input type="text" name="requested_code" inputmode="numeric" required></label>
      </div>
      <div class="row2">
        <label class="field"><span class="nm-lbl">직원명 <small>(본인 이름)</small></span><input type="text" name="contact_name" required autocomplete="off" placeholder="가입하는 분의 실명"></label>
        <label class="field"><span>연락처</span><input type="tel" name="phone"></label>
      </div>
      <div class="notice-box sales-rep" hidden>${salesHint()}</div>
      <label class="field"><span>이메일 (아이디)</span><input type="email" name="email" required autocomplete="email"></label>
      <label class="field"><span>비밀번호 <small>(8자 이상)</small></span><input type="password" name="password" minlength="8" required autocomplete="new-password"></label>
      <label class="field"><span>비밀번호 확인</span><input type="password" name="password2" minlength="8" required autocomplete="new-password"></label>
      <details class="pv-box"><summary>개인정보 수집·이용 안내 보기</summary>${PRIVACY_HTML}</details>
      <label class="pe-chk pv-agree"><input type="checkbox" name="privacy" required> <span><b>[필수]</b> 개인정보 수집·이용에 동의합니다</span></label>
      <button class="btn primary block">가입 신청</button>
    </form>
    <div class="switch">이미 계정이 있으신가요?<a href="#" data-m="login">로그인</a></div>`;
  if (mode === 'forgot') body = `
    <form id="f">
      <label class="field"><span>가입한 이메일</span><input type="email" name="email" required></label>
      <button class="btn primary block">재설정 메일 받기</button>
    </form>
    <div class="switch"><a href="#" data-m="login">로그인으로 돌아가기</a></div>`;
  if (mode === 'sent') body = `<div class="notice-box">입력하신 이메일로 메일을 보냈습니다.<br>메일의 링크를 눌러 진행해주세요.</div>
    <div class="switch"><a href="#" data-m="login">로그인으로</a></div>`;

  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>${title}</h1>${sub ? `<p class="sub">${sub}</p>` : ''}${body}</div></div>`;
  app.querySelectorAll('[data-m]').forEach((a) => a.onclick = (e) => { e.preventDefault(); renderAuth(a.dataset.m); });
  app.querySelectorAll('[name=requested_role]').forEach((r) => r.onchange = () => {
    const r = app.querySelector('[name=requested_role]:checked').value;
    app.querySelector('.seg-hint').textContent = r === 'owner' ? '대표자는 본사 담당자가 확인 후 승인합니다.'
      : r === 'prospect' ? '아직 대리점 코드가 없는 신규 대리점입니다. 가입하면 바로 개설 서류를 작성할 수 있습니다.' : '직원은 대리점 대표자가 가입을 승인합니다.';
    app.querySelector('.code-req').textContent = r === 'staff' ? '(직원은 필수)' : r === 'prospect' ? '(없으면 비움)' : '(아시면)';
    app.querySelector('.nm-lbl').innerHTML = r === 'staff' ? '직원명 <small>(본인 이름)</small>' : '대표자명 <small>(대표자 실명)</small>';
    const sr = app.querySelector('.sales-rep'); sr.hidden = r !== 'prospect';
    app.querySelector('[name=requested_code]').required = r !== 'prospect';
    app.querySelector('.code-req').textContent = r === 'prospect' ? '(없으면 비움)' : '';
    markReq();
  });
  // 칸마다 [필수]/[선택] 표시 — 구분(대표자·직원·신규)에 따라 바뀌는 칸도 같이 갱신
  function markReq() {
    app.querySelectorAll('#f .field').forEach((fl) => {
      const inp = fl.querySelector('input:not([type=radio]):not([type=checkbox]), select, textarea'), sp = fl.querySelector(':scope > span');
      if (!inp || !sp) return;
      sp.querySelector('.rq')?.remove();
      sp.insertAdjacentHTML('afterbegin', inp.required ? '<em class="rq req">필수</em>' : '<em class="rq opt">선택</em>');
    });
  }
  if (app.querySelector('[name=requested_role]')) { app.querySelector('.code-req').textContent = ''; markReq(); }
  const f = app.querySelector('#f'); if (!f) return;
  if (mode === 'signup' && salesToken !== null) f.querySelector('[value="prospect"]').click();
  if (mode === 'login' && safeLS.get(SAVED_ID_KEY)) setTimeout(() => f.password?.focus(), 0);
  f.onsubmit = async (e) => {
    e.preventDefault(); const v = form(f); const btn = f.querySelector('button'); btn.disabled = true;
    try {
      if (mode === 'login') {
        safeLS.set(KEEP_KEY, v.keep ? '1' : '0');
        if (v.save_id) safeLS.set(SAVED_ID_KEY, v.email.trim()); else safeLS.del(SAVED_ID_KEY);
        const { error } = await sb.auth.signInWithPassword({ email: v.email, password: v.password });
        if (error) throw new Error(kor(error.message));
      } else if (mode === 'signup') {
        if (v.requested_role === 'prospect') await resolveSales();
        if (v.password !== v.password2) throw new Error('비밀번호 확인이 일치하지 않습니다.');
        if (!v.privacy) throw new Error('개인정보 수집·이용에 동의해야 가입할 수 있습니다.');
        if (v.requested_role !== 'prospect' && !v.requested_code.trim()) throw new Error(v.requested_role === 'staff' ? '직원은 대리점 코드를 입력해야 대표자가 승인할 수 있습니다. 코드는 대표자에게 확인하세요.' : '대리점 코드를 입력해 주세요. 아직 코드가 없으면 [신규 대리점]으로 신청하세요.');
        const { data, error } = await sb.auth.signUp({
          email: v.email, password: v.password,
          options: { emailRedirectTo: location.origin + location.pathname,
            data: { requested_name: v.requested_name.trim(), requested_code: v.requested_code.trim(), requested_role: ['owner', 'prospect'].includes(v.requested_role) ? v.requested_role : 'staff',
                    contact_name: v.contact_name.trim(), phone: v.phone.trim(), ...(v.requested_role === 'prospect' ? { sales_link: salesToken, sales_rep: salesName } : {}), privacy_agreed_at: new Date().toISOString(), privacy_ver: PRIVACY_VER } },
        });
        if (error) throw new Error(kor(error.message));
        if (!data.session) renderAuth('sent');
      } else if (mode === 'forgot') {
        const { error } = await sb.auth.resetPasswordForEmail(v.email, { redirectTo: location.origin + location.pathname });
        if (error) throw error;
        renderAuth('sent');
      }
    } catch (err) { fail(err); btn.disabled = false; }
  };
}

// ---------------- 본사 직원 초대 (총관리자) ----------------
// Edge Function 'invite'가 계정을 본사 담당자로 만들고 초대 링크를 돌려줌 → 네이버웍스 메일·메신저로 전달
function inviteHq() {
  modal('본사 직원 초대', `<p class="hint">회사 메일로 <b>초대 메일을 바로 보냅니다.</b> 받은 사람은 메일의 버튼을 눌러 <b>비밀번호만 정하면</b> 바로 본사 담당자로 사용합니다. 담당 대리점은 <b>담당자 매핑표의 이름과 같으면 자동으로 연결</b>되니, 매핑표와 똑같은 이름으로 적어 주세요.</p>
    <label class="field"><span><em class="rq req">필수</em>이름</span><input type="text" name="name" required maxlength="30" autocomplete="off" placeholder="홍길동"></label>
    <label class="field"><span><em class="rq req">필수</em>회사 메일</span><input name="email" type="email" required autocomplete="off" placeholder="name@kicc.co.kr" pattern="[^@\\s]+@kicc\\.co\\.kr"></label>
    <label class="field"><span><em class="rq opt">선택</em>연락처</span><input name="phone" type="tel" autocomplete="off"></label>
    <p class="muted small">메일을 못 받았거나 링크가 만료됐다면 같은 메일로 다시 초대하면 새 메일이 갑니다.</p>`, async (v) => {
    const email = String(v.email || '').trim().toLowerCase();
    if (!/@kicc\.co\.kr$/.test(email)) throw new Error('회사 메일(@kicc.co.kr)만 초대할 수 있습니다.');
    const base = location.href.split(/[?#]/)[0];
    const { data, error } = await sb.functions.invoke('invite', { body: { email, name: v.name.trim(), phone: String(v.phone || '').trim(), redirect: `${base}?invite=1` } });
    let msg = data?.error;
    if (error && !msg) { try { msg = (await error.context?.json())?.error; } catch {} msg ||= /not found|404|Failed to send/i.test(error.message) ? '초대 기능(서버 함수 invite)이 아직 설치되지 않았습니다.' : error.message; }
    if (msg) throw new Error(msg);
    if (data.sent) toast(`${data.name}님(${data.email})에게 초대 메일을 보냈습니다.`);
    else setTimeout(() => inviteLinkDialog(data), 50);
    render();
  });
}
function inviteLinkDialog(d) {
  const site = location.href.split(/[?#]/)[0];
  const body = `${d.name}님, KICC 파트너센터 본사 계정 초대입니다.\n\n아래 링크를 눌러 비밀번호를 정하면 바로 사용할 수 있습니다. (링크는 24시간 동안만 유효)\n${d.link}\n\n이후 접속 주소: ${site}\n아이디: ${d.email}`;
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal card inv-box"><h3>초대 링크를 만들었습니다</h3>${d.mailError ? `<p class="hl small">메일 자동 발송이 안 돼서 링크로 대신 만들었습니다. (${esc(d.mailError)})</p>` : ''}
    <p class="hint"><b>${esc(d.name)}</b> (${esc(d.email)}) — 아래 안내문을 복사해 <b>네이버웍스 메일이나 메신저</b>로 보내 주세요. 링크는 <b>24시간 동안만</b> 유효합니다. 지나면 같은 메일로 다시 초대하면 됩니다.</p>
    <textarea class="inv-txt" readonly rows="8">${esc(body)}</textarea>
    <div class="inv-act"><button type="button" class="btn primary" id="invCopy">안내문 복사</button><a class="btn" href="mailto:${encodeURIComponent(d.email)}?subject=${encodeURIComponent('[KICC 파트너센터] 본사 계정 초대')}&body=${encodeURIComponent(body)}">메일 앱으로 보내기</a><button type="button" class="btn" id="invClose">닫기</button></div></div>`;
  document.body.appendChild(bg);
  const ta = bg.querySelector('.inv-txt');
  bg.querySelector('#invCopy').onclick = async () => { try { await navigator.clipboard.writeText(body); } catch { ta.select(); document.execCommand('copy'); } toast('복사했습니다. 네이버웍스로 보내 주세요.'); };
  bg.querySelector('#invClose').onclick = () => bg.remove();
}

// 초대 링크로 들어온 사람: 비밀번호부터 정하게
const INVITE_LANDING = new URLSearchParams(location.search).get('invite') === '1';
function renderWelcome() {
  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>환영합니다</h1><p class="sub">${esc(cfg.SITE_TITLE)} 본사 계정이 만들어졌습니다.<br>앞으로 로그인할 때 쓸 <b>비밀번호</b>를 정해 주세요.</p>
    <form id="f"><label class="field"><span>아이디</span><input type="text" value="${esc(me?.email || '')}" disabled></label>
    <label class="field"><span>비밀번호 <small>(8자 이상)</small></span><input type="password" name="password" minlength="8" required autocomplete="new-password"></label>
    <label class="field"><span>비밀번호 확인</span><input type="password" name="password2" minlength="8" required autocomplete="new-password"></label>
    <button class="btn primary block">비밀번호 정하고 시작하기</button></form></div></div>`;
  app.querySelector('#f').onsubmit = async (e) => {
    e.preventDefault(); const v = form(e.target);
    if (v.password !== v.password2) return fail(new Error('비밀번호 확인이 일치하지 않습니다.'));
    const { error } = await sb.auth.updateUser({ password: v.password });
    if (error) return fail(error);
    history.replaceState(null, '', location.pathname);
    toast('비밀번호를 정했습니다. 다음부터는 메일과 비밀번호로 로그인하세요.'); boot();
  };
}

function renderReset() {
  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>새 비밀번호 설정</h1><p class="sub">새로 사용할 비밀번호를 입력하세요.</p>
    <form id="f"><label class="field"><span>새 비밀번호</span><input type="password" name="password" minlength="8" required></label>
    <button class="btn primary block">변경</button></form></div></div>`;
  app.querySelector('#f').onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: form(e.target).password });
    if (error) return fail(error);
    toast('비밀번호가 변경됐습니다.'); boot();
  };
}

// 거절(중지)된 계정: 같은 메일로는 새로 가입이 안 되므로, 로그인 상태에서 신청서를 다시 냄 (v37)
function renderReapply() {
  const p = me || {}, r0 = salesName ? 'prospect' : ['owner', 'prospect'].includes(p.requested_role) ? p.requested_role : 'staff';
  const rb = (v, l) => `<label><input type="radio" name="requested_role" value="${v}" ${r0 === v ? 'checked' : ''}> ${l}</label>`;
  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>${esc(cfg.SITE_TITLE)}</h1><p class="sub">${esc(p.email || '')}</p>
    <div class="notice-box">가입 신청이 승인되지 않았습니다.<br>구분을 잘못 고르셨다면 아래에서 고쳐 <b>다시 신청</b>해 주세요. 비밀번호는 그대로 씁니다.</div>
    <form id="f">
      <div class="field"><span>구분</span><div class="seg">${rb('owner', '대표자')}${rb('staff', '직원')}${rb('prospect', '신규 대리점')}</div>
        <small class="muted seg-hint"></small></div>
      <div class="row2">
        <label class="field"><span>대리점명</span><input type="text" name="requested_name" required value="${esc(p.requested_name || '')}"></label>
        <label class="field"><span>대리점 코드 <small class="code-req"></small></span><input type="text" name="requested_code" inputmode="numeric" value="${esc(p.requested_code || '')}"></label>
      </div>
      <div class="row2">
        <label class="field"><span class="nm-lbl">이름</span><input type="text" name="contact_name" required autocomplete="off" value="${esc(p.contact_name || '')}"></label>
        <label class="field"><span>연락처</span><input type="tel" name="phone" value="${esc(p.phone || '')}"></label>
      </div>
      <div class="notice-box sales-rep" hidden>${salesHint()}</div>
      <button class="btn primary block">다시 신청</button>
    </form>
    <div class="switch"><a href="#" id="lo">로그아웃</a></div></div></div>`;
  app.querySelector('#lo').onclick = (e) => { e.preventDefault(); logout(); };
  const f = app.querySelector('#f');
  const sync = () => {
    const r = f.querySelector('[name=requested_role]:checked').value;
    f.querySelector('.seg-hint').textContent = r === 'owner' ? '대표자는 본사 담당자가 확인 후 승인합니다.' : r === 'prospect' ? '아직 대리점 코드가 없는 신규 대리점입니다. 신청하면 바로 개설 서류를 작성할 수 있습니다.' : '직원은 대리점 대표자가 가입을 승인합니다.';
    f.querySelector('.code-req').textContent = r === 'prospect' ? '(없으면 비움)' : '';
    f.querySelector('.nm-lbl').innerHTML = r === 'staff' ? '직원명 <small>(본인 이름)</small>' : '대표자명 <small>(대표자 실명)</small>';
    const sr = f.querySelector('.sales-rep'); sr.hidden = r !== 'prospect';
    f.requested_code.required = r !== 'prospect';
    f.querySelectorAll('.field').forEach((fl) => {
      const inp = fl.querySelector('input:not([type=radio])'), sp = fl.querySelector(':scope > span'); if (!inp || !sp) return;
      sp.querySelector('.rq')?.remove(); sp.insertAdjacentHTML('afterbegin', inp.required ? '<em class="rq req">필수</em>' : '<em class="rq opt">선택</em>');
    });
  };
  f.querySelectorAll('[name=requested_role]').forEach((x) => { x.onchange = sync; }); sync();
  f.onsubmit = async (e) => {
    e.preventDefault(); const v = form(f), btn = f.querySelector('button'); btn.disabled = true;
    try {
      if (v.requested_role === 'prospect') await resolveSales();
      const { data, error } = v.requested_role === 'prospect'
        ? await sb.rpc('reapply_prospect', {p_name:v.requested_name,p_contact:v.contact_name,p_phone:v.phone,p_token:salesToken})
        : await sb.rpc('reapply_signup', { p_role: v.requested_role, p_name: v.requested_name, p_code: v.requested_code, p_contact: v.contact_name, p_phone: v.phone, p_sales_rep: v.sales_rep || null });
      if (error) throw error;
      toast(data === 'approved' ? '다시 신청했습니다. 바로 개설 서류를 작성할 수 있습니다.' : '다시 신청했습니다. 승인되면 사용할 수 있습니다.');
      boot();
    } catch (er) { fail(er); btn.disabled = false; }
  };
}

function renderWait(msg) {
  app.innerHTML = `<div class="auth-wrap"><div class="auth-card"><h1>${esc(cfg.SITE_TITLE)}</h1><p class="sub">${esc(me?.email || '')}</p>
    <div class="notice-box">${esc(msg)}</div><div class="switch"><a href="#" id="lo">로그아웃</a></div></div></div>`;
  app.querySelector('#lo').onclick = (e) => { e.preventDefault(); logout(); };
}

function resetView() {
  Object.assign(st, { postId: null, compose: false, noticeId: null, noticeEdit: null, libEdit: null, obId: null, obEdit: null, ctId: null, ctEdit: null });
}

// ---------------- 브라우저 뒤로가기: 사이트 안에서 이전 화면으로 ----------------
// 화면 상태(st) 전체를 기록 — 새 화면 상태(정산 탭·월·대리점 등)도 따로 등록하지 않아도 뒤로가기가 이전 단계로 감
const NAV_SKIP = new Set(['hqOpen', 'agOpen']);   // 열고 닫는 메뉴 같은 순간 상태는 기록하지 않음
const navState = () => { const o = {}; for (const [k, v] of Object.entries(st)) if (!NAV_SKIP.has(k) && (v === null || typeof v !== 'object')) o[k] = v; return o; };
const navSnap = () => JSON.stringify(navState());
const EDIT_KEYS = ['compose', 'noticeEdit', 'libEdit', 'obEdit', 'ctEdit'];
let navFromPop = false;
function syncHistory() {
  if (navFromPop) { navFromPop = false; return; }
  const snap = navSnap(), cur = history.state?.nav;
  if (cur === snap) return;
  // 작성 화면에서 저장하고 나올 때는 작성 화면을 기록에서 지워, 뒤로가기로 다시 열리지 않게
  let prev = null; try { prev = cur ? JSON.parse(cur) : null; } catch { prev = null; }
  const wasEdit = prev && !Array.isArray(prev) && EDIT_KEYS.some((k) => prev[k]), isEdit = EDIT_KEYS.some((k) => st[k]);
  if (!prev || Array.isArray(prev) || (wasEdit && !isEdit)) history.replaceState({ nav: snap }, ''); else history.pushState({ nav: snap }, '');
}
window.addEventListener('popstate', (e) => {
  if (!me) return;
  const open = document.querySelectorAll('.modal-bg, .lightbox');
  const editing = EDIT_KEYS.some((k) => st[k]);
  if (editing && !open.length && !confirm('작성 중인 내용은 저장되지 않습니다. 이전 화면으로 갈까요?')) { history.pushState({ nav: navSnap() }, ''); return; }
  open.forEach((x) => x.remove());
  let nav = null; try { nav = JSON.parse(e.state?.nav || 'null'); } catch { nav = null; }
  if (!nav || Array.isArray(nav)) return;
  for (const k of Object.keys(st)) if (!(k in ST0) && !NAV_SKIP.has(k)) delete st[k];
  Object.assign(st, ST0, nav);
  navFromPop = true; window.scrollTo(0, 0); render();
});

// ---------------- 사이트 바로가기 (대리점) ----------------
// 목록은 FAQ '업무에 자주 쓰는 사이트' 표에서 읽음 → FAQ만 고치면 바로가기도 같이 바뀜. 못 읽으면 아래 기본 목록
const SITES0 = [
  ['이지포스 ASP', 'https://smart.easypos.net', '이지포스 가맹점·포스 설정 관리'], ['이지샵', 'https://www.easyshop.co.kr/', '이지샵 사이트'],
  ['이지톡페이', 'https://www.easytalkpay.co.kr', '비대면 간편결제 이지톡페이 소개'], ['이지몰', 'https://easymall.kicc.co.kr/', '대리점 장비·상품 출고(주문)'],
  ['스마트오피스', 'https://smartoffice.kicc.co.kr', '대리점 원장 조회'], ['네이버페이 파트너센터', 'https://partners.pay.naver.com/', '네이버 커넥트(Npay connect) 관련 업무'],
  ['EasyPOS 개발 공유 (노션)', 'https://kicc.notion.site/EasyPOS-3819897cb9888085beecffc427b00d70', '이지포스 개발·업데이트 사항'],
  ['Npay connect 대리점 가이드', 'https://guide.naverfincorp.com/partner', '네이버 커넥트 사용 가이드·공지'],
];
let sitesCache = null;
async function loadSites() {
  if (sitesCache) return sitesCache;
  try {
    const { data } = await sb.from('faqs').select('answer').ilike('question', '%자주 쓰는 사이트%').limit(1).maybeSingle();
    const rows = [...String(data?.answer || '').matchAll(/^\|\s*\[([^\]]+)\]\((https?:[^)\s]+)\)\s*\|\s*(.*?)\s*\|\s*$/gm)]
      .map((m) => [m[1].replace(/\s*\([^)]*\)\s*$/, ''), m[2], m[3].replace(/\*\*/g, '')]);
    sitesCache = rows.length ? rows : SITES0;
  } catch { sitesCache = SITES0; }
  return sitesCache;
}
// 버튼 아래로 펼쳐지는 목록 (그룹: KICC 업무 / 네이버 / 참고)
async function sitesPanel(ev) {
  const btn = ev?.currentTarget;
  const old = document.querySelector('.sl-pop'); if (old) { old.remove(); return; }
  const list = await loadSites();
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  const grp = (n, u) => (/네이버|npay|naver/i.test(n + u) ? '네이버' : /노션|notion|개발/i.test(n + u) ? '참고' : 'KICC 업무');
  const groups = ['KICC 업무', '네이버', '참고'].map((g) => [g, list.filter(([n, u]) => grp(n, u) === g)]).filter(([, l]) => l.length);
  const pop = document.createElement('div'); pop.className = 'sl-pop'; pop.setAttribute('role', 'menu');
  pop.innerHTML = `<div class="sl-top">자주 쓰는 사이트</div>${groups.map(([g, l]) => `<div class="sl-g"><div class="sl-gt">${g}</div>${l.map(([n, u, d]) => `<a class="sl-row" role="menuitem" href="${esc(u)}" target="_blank" rel="noopener"><span class="sl-t"><b>${esc(n.replace(/\s*\((노션|notion)\)\s*$/i, ''))}</b><small>${esc(d)}</small></span><span class="sl-h">${esc(host(u))}<i></i></span></a>`).join('')}</div>`).join('')}`;
  document.body.appendChild(pop);
  const place = () => {
    const r = btn?.getBoundingClientRect(), w = Math.min(420, window.innerWidth - 16);
    pop.style.width = `${w}px`;
    pop.style.top = `${(r ? r.bottom : 60) + 8}px`;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, (r ? r.right : window.innerWidth) - w))}px`;
  };
  place();
  const close = () => { pop.remove(); document.removeEventListener('mousedown', out, true); document.removeEventListener('keydown', key); window.removeEventListener('resize', close); window.removeEventListener('scroll', close, true); };
  const out = (e) => { if (!pop.contains(e.target) && !btn?.contains(e.target)) close(); };
  const key = (e) => { if (e.key === 'Escape') close(); };
  setTimeout(() => { document.addEventListener('mousedown', out, true); document.addEventListener('keydown', key); window.addEventListener('resize', close); window.addEventListener('scroll', close, true); });
  pop.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setTimeout(close, 50)));
}

// ---------------- 공통 화면 틀 ----------------
// 메뉴 숫자(알림 배지) — 9개 조회를 한꺼번에(병렬) 하고 20초 동안 재사용 → 메뉴를 누를 때마다 기다리지 않음
let badgeCache = null;
const bustBadges = () => { badgeCache = null; };
async function loadBadges() {
  const seenN = safeLS.get(`portal_notice_seen_${me.id}`) || '1970-01-01';
  const seenL = safeLS.get(`portal_lib_seen_${me.id}`) || new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
  const key = `${me.id}|${seenN}|${seenL}`;
  if (badgeCache && badgeCache.key === key && Date.now() - badgeCache.at < 20000) return badgeCache.v;
  const z = Promise.resolve({}), agencySide = !isAdmin() && !isProspect() && me.agency_code;
  const [pend, mm, nn, nl, docs, ob, ct, mo, qs, oo, on] = await Promise.all([
    isAdmin() ? sb.from('profiles').select('id', { count: 'exact', head: true }).eq('status', 'pending') : z,
    isOwner() ? sb.rpc('my_members') : z,
    sb.from('notices').select('id', { count: 'exact', head: true }).gt('created_at', seenN),
    sb.from('lib_pages').select('id', { count: 'exact', head: true }).gt('created_at', seenL),
    isOwner() ? sb.from('agency_docs').select('id', { count: 'exact', head: true }).is('first_viewed_at', null) : z,
    isAdmin() ? sb.from('onboard_apps').select('id', { count: 'exact', head: true }).eq('status', 'submitted') : z,
    isAdmin() || isOwner() ? sb.from('contracts').select('id', { count: 'exact', head: true }).eq('status', isAdmin() ? 'agency_signed' : 'sent') : z,
    agencySide ? sb.from('agency_menus').select('hidden').eq('agency_code', me.agency_code).maybeSingle() : z,
    isAdmin() ? sb.from('posts').select('id',{count:'exact',head:true}).eq('kind','question').in('question_state',Q_ACTIVE)
      : agencySide ? sb.from('posts').select('id,comments(author_role,created_at)').eq('agency_code', me.agency_code).eq('kind', 'question').order('last_activity', { ascending: false }).limit(100) : z,
    agencySide ? sb.rpc('order_open') : z,
    isAdmin() ? sb.from('orders').select('id', { count: 'exact', head: true }).is('mailed_at', null).neq('status', 'canceled') : z,
  ]);
  // 문의 알림: 본사 = 답변이 필요한 문의 수 / 대리점 = 아직 읽지 않은 새 답변 수
  const lastCmt = (p) => (p.comments || []).slice().sort((a, b) => a.created_at.localeCompare(b.created_at)).pop();
  let qCnt = 0;
  if (isAdmin()) qCnt = qs.count || 0;
  else if (agencySide) {
    const answered = (qs.data || []).filter((p) => ['admin','manager'].includes(lastCmt(p)?.author_role));
    const { mine } = answered.length ? await readMap(answered.map((p) => p.id)) : { mine: {} };
    qCnt = answered.filter((p) => !mine[p.id] || new Date(mine[p.id]) < new Date(lastCmt(p).created_at)).length;
  }
  const v = {
    pendingCnt: pend.count || 0,
    memberPending: (mm.data || []).filter((m) => m.status === 'pending').length,
    newNotice: nn.count || 0, newLib: nl.count || 0,
    newDocs: docs.error ? 0 : docs.count || 0, obPending: ob.count || 0, orderOpen: !oo.error && oo.data === true, orderNew: on.error ? 0 : on.count || 0, orderReady: isAdmin() && !on.error,
    ctCnt: ct.count || 0, ctReady: (isAdmin() || isOwner()) && !ct.error,
    menuHidden: agencySide && !mo.error && mo.data ? mo.data.hidden || [] : [],
    qCnt,
  };
  badgeCache = { key, at: Date.now(), v };
  return v;
}

async function render() {
  syncHistory();
  if (!touchedSeen && !isAdmin()) { touchedSeen = true; sb.rpc('touch_seen').then(() => {}); }
  const { pendingCnt, memberPending, newNotice, newLib, newDocs, obPending, ctCnt, ctReady, menuHidden, qCnt, orderOpen, orderNew, orderReady } = await loadBadges();
  const seenKey = `portal_notice_seen_${me.id}`, libSeenKey = `portal_lib_seen_${me.id}`;
  // 대리점: 본사가 꺼 둔 메뉴
  if (!isAdmin() && !isProspect() && me.agency_code) {
    menuOff = new Set(menuHidden);
    if (menuOff.has(st.tab)) { resetView(); st.tab = 'home'; }
  }
  // 본사: 공통 메뉴 + [본사 관리] 묶음 (누르면 바로 아래에 하위 메뉴)
  const HQ_TABS = [['inbox', '최근 문의', '', qCnt], ['board', '대리점별 게시판', ''], ['files', '대리점 자료함', ''], ['issues', '기술 이슈', ''], ['activity', '대리점 활동', ''], ['useract', '사용자 활동', ''], ['settle', '정산 자료', ''], ['orders', '장비 주문', '', orderNew], ['onboarding', '개설 신청', '', obPending],
    ['contracts', '전자계약', '', ctCnt], ['users', '가입 승인', '', pendingCnt], ['menus', '메뉴 권한', ''], ['agencies', '대리점 관리', ''], ['hqmap', '담당자 매핑', '']].filter(([k]) => isSuper() || !['agencies', 'useract', 'hqmap'].includes(k));
  const inHq = isAdmin() && HQ_TABS.some(([k]) => k === st.tab);
  // 본사 관리 메뉴 묶음 (많아진 메뉴를 성격별로)
  const HQ_GROUPS = [['소통', '', ['inbox', 'board', 'files']], ['대리점', '', ['activity', 'useract', 'users', 'agencies', 'hqmap', 'menus']],
    ['계약·정산', '', ['orders', 'onboarding', 'contracts', 'settle']], ['데이터', '', ['issues']]]
    .map(([g, ic, ks]) => [g, ic, ks.map((k) => HQ_TABS.find((t) => t[0] === k)).filter(Boolean)]).filter(([, , items]) => items.length);
  const curGroup = HQ_GROUPS.find(([, , items]) => items.some(([k]) => k === st.tab));
  const hqItem = ([k, l, ic, c]) => `<button class="hq-item ${st.tab === k ? 'on' : ''}" data-tab="${k}"><span class="hq-ic">${ic}</span>${l}${c ? `<span class="cnt">${c}</span>` : ''}</button>`;
  // 두 홈 화면 앱의 이름이 같아 미리보기에서도 운영 등록 화면을 명시적으로 안내한다.
  const epShortcut = isSuper() && me.status === 'approved'
    ? `<a class="ep-shortcut" href="https://kiccpartner.ssokpos.com/?go=easypos&amp;entry=admin-menu">
        <strong>이지포스 상품등록</strong><span>운영 화면 열기</span><b aria-hidden="true">›</b></a>` : '';
  const hqSum = HQ_TABS.reduce((a, t) => a + (t[3] || 0), 0);
  const tabs = isProspect() ? [['onboard', '대리점 개설 신청']] : isAdmin()
    ? [['home', '홈'], ['notices', '공지사항'], ['library', '자료실'], ['faq', 'FAQ']]
    : [['home', '홈'], ...(orderOpen || st.tab === 'order' ? [['order', '장비 주문']] : []), ['notices', '공지사항', newNotice], ['library', '자료실'], ['faq', 'FAQ'], ['board', '1:1 문의', qCnt],
       ['contracts', '전자계약', ctCnt], ['settle', '정산·지급', newDocs], ['myagency', '직원 관리', memberPending]].filter(([k]) => (isOwner() || !OWNER_ONLY.has(k)) && (k !== 'contracts' || ctReady) && menuOn(k));
  const ICON = { order: ico('box'), home: ico('home'), notices: ico('megaphone'), library: ico('book'), faq: ico('help'), board: ico('chat'), myagency: ico('users'), contracts: ico('pen'), settle: ico('won') };
  if (!isAdmin() && !tabs.some(([k]) => k === st.tab) && !(st.tab === 'search' && !isProspect())) st.tab = tabs[0][0];
  const whoName = isProspect() ? `<b>${esc(me.requested_name || '신규 대리점')}</b> · ${esc(me.contact_name || me.email)} <span class="role-chip">신규 대리점</span>` : isAdmin() ? `${esc(me.contact_name || me.email)} <span class="role-chip owner">${isSuper() ? '총관리자' : '본사 담당자'}</span>` : `<span class="wm-n"><b>${esc(agencyName(me.agency_code))}</b> · ${esc(me.contact_name || me.email)}</span> <span class="role-chip ${me.agency_role}">${ROLE_LABEL[me.agency_role] || '직원'}</span>`;
  app.innerHTML = `
    <header class="top"><div class="top-in">
      <div class="brand">${esc(cfg.SITE_TITLE)}</div>
      ${isProspect() ? '<div class="grow"></div>' : `<form class="gsearch" id="gs"><input type="search" name="q" placeholder="전체 검색 (공지·자료실·게시판)" value="${esc(st.tab === 'search' ? st.gq : '')}"></form>`}
      <div class="who">${isAdmin() ? `<button type="button" class="bell" id="bell" title="휴대폰 알림" aria-label="휴대폰 알림">${ico('bell')}</button>` : '<button type="button" class="site-btn-m" data-sites title="자주 쓰는 사이트">바로가기</button>'}<button type="button" class="who-me" id="myInfo" title="내 정보 (이름·연락처 수정)">${whoName}</button><button class="btn small" id="logout">로그아웃</button></div>
    </div>
    <nav class="tabs">${tabs.map(([k, l, c]) => `<button class="tab ${st.tab === k ? 'on' : ''}" data-tab="${k}">${l}${c ? `<span class="cnt">${c}</span>` : ''}</button>`).join('')}
      ${!isAdmin() ? '<button type="button" class="tab site-btn" data-sites>사이트 바로가기</button>' : ''}
      ${isAdmin() ? `<button class="tab hq-btn ${inHq ? 'on' : ''}" id="hqBtn" aria-expanded="${st.hqOpen ? 'true' : 'false'}"><span class="hq-word">본사 </span>관리${hqSum ? `<span class="cnt">${hqSum}</span>` : ''}<span class="hq-caret">▾</span></button>` : ''}</nav>
    ${isAdmin() ? `<div class="hq-panel" id="hqSub" ${st.hqOpen ? '' : 'hidden'}>${epShortcut}<div class="hq-panel-in">${HQ_GROUPS.map(([g, ic, items]) => `<section class="hq-grp ${curGroup && curGroup[0] === g ? 'cur' : ''}"><h4>${ic} ${g}${items.reduce((a, t) => a + (t[3] || 0), 0) ? `<span class="cnt">${items.reduce((a, t) => a + (t[3] || 0), 0)}</span>` : ''}</h4>${items.map(hqItem).join('')}</section>`).join('')}</div></div>
    ${curGroup && !st.hqOpen ? `<nav class="hq-sub"><div class="hq-sub-in"><span class="hq-lab">본사 관리 › ${curGroup[1]} ${curGroup[0]}</span>${curGroup[2].map(hqItem).join('')}</div></nav>` : ''}` : ''}
    </header>
    <main id="main"></main>
    ${!isAdmin() && tabs.length > 1 ? (() => {
      // 모바일 하단 메뉴: 5개가 넘으면 자주 쓰는 4개 + [더보기]
      const PRI = ['home', 'order', 'board', 'settle', 'contracts', 'notices', 'library', 'faq', 'myagency'];
      const main4 = tabs.length > 5 ? PRI.map((k) => tabs.find((t) => t[0] === k)).filter(Boolean).slice(0, 4) : tabs;
      const more = tabs.filter((t) => !main4.includes(t)), moreCnt = more.reduce((a, t) => a + (t[2] || 0), 0);
      const btn = ([k, l, c]) => `<button class="${st.tab === k ? 'on' : ''}" data-tab="${k}"><span class="bi">${ICON[k]}${c ? `<i>${c}</i>` : ''}</span>${l}</button>`;
      return `<nav class="bnav" style="--n:${main4.length + (more.length ? 1 : 0)}">${main4.map(btn).join('')}
        ${more.length ? `<button class="${more.some((t) => t[0] === st.tab) ? 'on' : ''}" id="bnMore" aria-expanded="false"><span class="bi">☰${moreCnt ? `<i>${moreCnt}</i>` : ''}</span>더보기</button>` : ''}</nav>
        ${more.length ? `<div class="bn-sheet" id="bnSheet" hidden>${more.map(([k, l, c]) => `<button class="${st.tab === k ? 'on' : ''}" data-tab="${k}"><span>${ICON[k]}</span>${l}${c ? `<span class="cnt">${c}</span>` : ''}</button>`).join('')}</div>` : ''}`;
    })() : ''}`;
  app.classList.toggle('agency-ui', !isAdmin());
  app.querySelector('#logout').onclick = logout;
  app.querySelectorAll('[data-sites]').forEach((b) => b.onclick = sitesPanel);
  const bell = app.querySelector('#bell'); if (bell) { bell.onclick = pushPanel; bell.classList.toggle('on', pushState === 'on'); }
  app.querySelector('#myInfo').onclick = () => modal('내 정보', `<p class="hint">화면 인사말과 문의·계약 기록에 표시되는 이름입니다.</p>
    <label class="field"><span>${isAdmin() ? '이름' : me.agency_role === 'owner' ? '대표자명' : '직원명'}</span><input type="text" name="name" required maxlength="30" autocomplete="off" value="${esc(me.contact_name || '')}"></label>
    <label class="field"><span>연락처</span><input type="tel" name="phone" maxlength="20" value="${esc(me.phone || '')}"></label>
    <p class="hint">아이디(이메일): ${esc(me.email || '')}</p>`, async (v) => {
    const { error } = await sb.rpc('update_my_profile', { p_name: v.name.trim(), p_phone: v.phone.trim() });
    if (error) throw (/function|update_my_profile/i.test(error.message) ? new Error('이름 수정 기능을 쓰려면 데이터베이스 변경(v23)이 필요합니다. 본사에 문의해 주세요.') : error);
    Object.assign(me, { contact_name: v.name.trim(), phone: v.phone.trim() }); toast('저장했습니다.'); render();
  });
  if (app.querySelector('#gs')) app.querySelector('#gs').onsubmit = (e) => {
    e.preventDefault(); const q = cleanQ(e.target.q.value); if (!q) return;
    resetView(); st.tab = 'search'; st.gq = q; render();
  };
  // 상단 메뉴를 누르면 그 메뉴의 첫 화면으로 (보던 글·분류·검색·필터 초기화)
  // 사이트 원칙: 메뉴를 (다시) 누르면 항상 그 메뉴의 첫 화면 — 화면 안에서 고른 탭·월·대리점·검색 등을 모두 지움
  const goTab = (t) => {
    resetView();
    for (const k of Object.keys(st)) if (!(k in ST0)) delete st[k];
    Object.assign(st, ST0, { tab: t, agency: isAdmin() ? agencies[0]?.code || null : me.agency_code });
    window.scrollTo(0, 0); render();
  };
  app.querySelectorAll('[data-tab]').forEach((b) => b.onclick = () => { st.hqOpen = false; goTab(b.dataset.tab); });
  const bnMore = app.querySelector('#bnMore'), bnSheet = app.querySelector('#bnSheet');
  if (bnMore) bnMore.onclick = (e) => { e.stopPropagation(); bnSheet.hidden = !bnSheet.hidden; bnMore.setAttribute('aria-expanded', String(!bnSheet.hidden)); };
  if (bnSheet) app.onclick = (e) => { if (!bnSheet.hidden && !bnSheet.contains(e.target) && e.target !== bnMore) { bnSheet.hidden = true; bnMore.setAttribute('aria-expanded', 'false'); } };
  const hqBtn = app.querySelector('#hqBtn');
  if (hqBtn) {
    const sub = app.querySelector('#hqSub'), bar = app.querySelector('.hq-sub');
    const setOpen = (open) => { sub.hidden = !open; st.hqOpen = open; hqBtn.setAttribute('aria-expanded', String(open)); if (bar) bar.hidden = open; };
    hqBtn.onclick = (e) => { e.stopPropagation(); setOpen(sub.hidden); };
    hqOutside = (e) => { if (!sub.isConnected || sub.hidden) return; if (e.type === 'keydown' ? e.key === 'Escape' : !sub.contains(e.target) && !hqBtn.contains(e.target)) setOpen(false); };
    if (!hqBound) { hqBound = true; document.addEventListener('click', (e) => hqOutside(e)); document.addEventListener('keydown', (e) => hqOutside(e)); }
  }
  app.querySelector('.brand').onclick = () => goTab('home');
  // 로그인 후 처음 한 번: 새 알림 요약 팝업
  if (!isProspect()) showLoginBrief(isAdmin()
    ? [['inbox', '답변이 필요한 문의', qCnt], ['contracts', '본사 날인이 필요한 전자계약', ctCnt], ['users', '가입 승인 대기', pendingCnt], ['onboarding', '검토할 개설 신청', obPending]]
    : [['board', '답변이 도착한 문의', qCnt], ['notices', '새 공지사항', newNotice || 0], ['library', '새로 올라온 자료', newLib || 0], ['settle', '새 정산·지급 자료', newDocs], ['contracts', '날인할 전자계약', ctReady ? ctCnt : 0], ['myagency', '직원 가입 승인 대기', memberPending]].filter(([k]) => menuOn(k)),
  goTab, { seenNotice: safeLS.get(seenKey) || '1970-01-01', seenLib: safeLS.get(libSeenKey) || new Date(Date.now() - 14 * 864e5).toISOString(),
    // [확인]을 누르면 공지·자료는 본 것으로 처리 (문의 답변·계약·정산은 처리할 때까지 계속 알림)
    onConfirm: isAdmin() ? null : () => { const now = new Date().toISOString(); safeLS.set(seenKey, now); safeLS.set(libSeenKey, now); } });
  if (st.tab === 'notices') safeLS.set(seenKey, new Date().toISOString());
  if (st.tab === 'library') safeLS.set(libSeenKey, new Date().toISOString());
  const main = app.querySelector('#main');
  main.innerHTML = '<div class="empty">불러오는 중…</div>';
  try {
    if (st.tab === 'home') return await viewHome(main, { pendingCnt });
    if (st.tab === 'faq') return await viewFaq(main);
    if (st.tab === 'onboard') return isProspect() ? await viewOnboard(main) : null;
    if (st.tab === 'onboarding') return isAdmin() ? await viewOnboardAdmin(main) : null;
    if (st.tab === 'contracts') return (isAdmin() || isOwner()) ? await viewContracts(main) : null;
    if (st.tab === 'myagency') return isOwner() ? await viewMyAgency(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'search') return await viewSearch(main);
    if (st.tab === 'notices') return await viewNotices(main);
    if (st.tab === 'library') return await viewLibrary(main);
    if (st.compose) return await viewCompose(main);
    if (st.postId) return await viewPost(main);
    if (st.tab === 'inbox') return await viewInbox(main);
    if (st.tab === 'board') return await viewBoard(main);
    if (st.tab === 'files') return await viewFiles(main);
    if (st.tab === 'users') return await viewUsers(main);
    if (st.tab === 'agencies') return isSuper() ? await viewAgencies(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'menus') return isAdmin() ? await viewMenus(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'useract') return isSuper() ? await viewUserActivity(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'hqmap') return isSuper() ? await viewHqMap(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'issues') return isAdmin() ? await viewIssues(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'activity') return isAdmin() ? await viewActivity(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'order') return isAdmin() ? viewHome(main, { pendingCnt }) : await viewOrder(main);
    if (st.tab === 'orders') return isAdmin() ? await viewOrdersAdmin(main) : viewHome(main, { pendingCnt });
    if (st.tab === 'settle') return isAdmin() ? await viewSettleAdmin(main) : me?.role === 'agency' ? await viewSettle(main) : viewHome(main, { pendingCnt });
  } catch (e) { fail(e); main.innerHTML = '<div class="empty">불러오지 못했습니다.</div>'; }
}

// =====================================================================
//  기술 이슈 (본사 전용) — 주간 영업일지에서 뽑은 기술 이슈·기능 제약 모음
//  검색: 동의어 확장 + 글자 2개 묶음(바이그램) 유사도 → 표현이 달라도 비슷한 이슈를 찾음
// =====================================================================
const ISSUE_CATS = [['pay', '카드 승인·취소'], ['dev', '단말기·리더기'], ['pos', 'EasyPOS·키오스크·오더'], ['easy', '간편결제·QR'],
  ['connect', '네이버 커넥트·플레이스'], ['data', '매출 전송·전문'], ['api', '외부 연동·API'], ['fuel', '주유·충전소'], ['sec', '보안·인증']];
const ISSUE_CAT = Object.fromEntries(ISSUE_CATS);
const ISSUE_ST = { '해결': 'ok', '진행': 'ing', '미정': 'todo', '불가': 'no', '참고': 'ref' };
// 같은 뜻으로 쓰이는 말 묶음 (검색어 하나가 묶음에 들어 있으면 묶음 전체로 찾음)
const ISSUE_SYN = [
  ['먹통', '멈춤', '멈춰', '프리징', '다운', '응답없음', '무반응', '안켜', '꺼짐', '재부팅', '리부팅', '튕김', '버벅'],
  ['오류', '에러', '실패', '안됨', '안되', '불가', '장애', '문제', '이상'],
  ['승인', '결제', '거래'], ['취소', '환불', '반품', '망취소'],
  ['이지포스', 'easypos', '포스기', '포스', 'pos'], ['키오스크', 'kiosk', '무인'], ['테이블오더', '태블릿', '전자메뉴판', '오더', '주문'],
  ['단말기', '단말', '카드단말기', '카드단말', '신용카드단말기', 'cat'], ['리더기', '카드리더', '서명패드', '사인패드', 'ic리더', '카드리더기'],
  ['큐알', 'qr', '바코드', '스캔', '스캐너'], ['간편결제', '페이', '카카오페이', '네이버페이', '삼성페이', '애플페이', '제로페이', '페이코'],
  ['커넥트', '네이버커넥트', 'npayconnect', '네이버페이커넥트', '엔페이커넥트', 'n페이커넥트', 'connect'], ['네이버', '플레이스', '스마트플레이스'], ['전송', '전문', '매출', '집계', '정산', '누락'],
  ['연동', 'api', '인터페이스', '외부', '모듈', 'sdk'], ['주유', '주유기', '주유소', '셀프주유', 'ods'], ['충전', '충전소', 'ev', '전기차', '충전기'],
  ['인증', '인증서', '보안', '무결성', '암호', '키'], ['프린터', '출력', '영수증', '인쇄', '용지'],
  ['와이파이', 'wifi', '무선', '랜', '통신', '네트워크', '인터넷', 'lte'], ['업데이트', '패치', '버전', '펌웨어', '커널'],
  ['느림', '지연', '속도', '오래', '늦'], ['요청', '개발', '기능', '추가', '지원', '제약'],
  ['이중승인', '중복승인', '중복결제', '이중결제', '두번'], ['거절', '승인거절', '거부', '실패'],
  ['환불', '부분취소', '반품', '교환'], ['배달', '배민', '쿠팡이츠', '요기요', '배달앱'],
  ['현금영수증', '현영', '지출증빙', '소득공제'], ['상품권', '모바일상품권', '쿠폰', '기프티콘'],
  ['멤버십', '포인트', '적립', '스탬프'], ['설치', '셋업', '재설치', '설치파일'],
  ['로그인', '접속', '연결', '재접속'], ['주방', 'kds', '주방프린터', '주방주문서'],
];
const isNorm = (t) => String(t || '').toLowerCase().replace(/[\s·.,/()\-_]+/g, '');
const bigrams = (t) => { const s = isNorm(t), out = new Set(); for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2)); if (s.length === 1) out.add(s); return out; };
// 공백을 지운 뒤 긴 표현부터 분리한다. '카드 단말 기 오류'와 '카드단말기오류'는 같은 두 조건이다.
const ISSUE_WORDS = [...new Set(ISSUE_SYN.flat())].filter(w => w.length >= 2).sort((a, b) => b.length - a.length);
function issueTerms(q) {
  const input = isNorm(cleanQ(q)), words = [];
  let start = 0;
  for (let i = 0; i < input.length;) {
    const match = ISSUE_WORDS.find(w => input.startsWith(w, i));
    if (!match) { i++; continue; }
    if (start < i) words.push(input.slice(start, i));
    words.push(match);
    i += match.length; start = i;
  }
  if (start < input.length) words.push(input.slice(start));
  return words.map(w => {
    const group = ISSUE_SYN.find(g => g.includes(w)) || [];
    return { w, syn: group.filter(x => x !== w) };
  });
}
function issueScore(it, terms) {
  const title = isNorm(it.title), body = isNorm(it.symptom) + isNorm(it.cause_action), kw = isNorm(it.keywords);
  const category = isNorm(ISSUE_CAT[it.cat]);
  const all = title + body + kw;
  let total = 0, hitTerms = 0;
  for (const t of terms) {
    let sc = 0;
    if (title.includes(t.w)) sc = 10; else if (kw.includes(t.w)) sc = 8; else if (body.includes(t.w)) sc = 6;
    // 제목 일치가 있어도 동의어가 관련도 하한(45%) 아래로 사라지지 않게 한다.
    else if (t.syn.some(x => title.includes(x))) sc = 8;
    else if (t.syn.some(x => all.includes(x))) sc = 5;
    else if (category.includes(t.w) || t.syn.some(x => category.includes(x))) sc = 3;
    else if (t.w.length >= 3) { // 비슷한 표현: 바이그램이 절반 이상 겹치면
      const bg = bigrams(t.w), have = bigrams(all); let m = 0; bg.forEach((b) => { if (have.has(b)) m++; });
      if (bg.size && m / bg.size >= 0.6) sc = 2 * (m / bg.size);
    }
    if (sc) hitTerms++; total += sc;
  }
  if (!hitTerms) return 0;
  return total * (hitTerms / terms.length) + Math.min(it.n || 1, 10) * 0.05;
}
// 자주 나오는 키워드 (검색어 동의어 목록에서 많이 언급된 순)
function issuePopular(all) {
  const m = new Map();
  all.forEach((it) => String(it.keywords || '').split(',').map((w) => w.trim()).filter((w) => w.length >= 2 && w.length <= 8 && !/^[A-Z]{1,3}-?\d/.test(w))
    .forEach((w) => m.set(w, (m.get(w) || 0) + (it.n || 1))));
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([w]) => w);
}
// 비슷한 이슈 (제목·검색어 글자 묶음이 많이 겹치는 순)
function issueSimilar(it, all) {
  const mine = bigrams(`${it.title} ${it.keywords}`);
  return all.filter((x) => x.id !== it.id).map((x) => {
    const o = bigrams(`${x.title} ${x.keywords}`); let m = 0; mine.forEach((b) => { if (o.has(b)) m++; });
    return { x, s: m / Math.max(1, Math.min(mine.size, o.size)) + (x.cat === it.cat ? 0.05 : 0) };
  }).filter((r) => r.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3).map((r) => r.x);
}
function issueCsv(rows) {
  const head = ['번호', '카테고리', '유형', '상태', '제목', '증상', '원인·조치', '처음', '마지막', '언급 횟수', '출처'];
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = rows.map((it) => [it.id, ISSUE_CAT[it.cat] || it.cat, it.type === 'r' ? '기능 제약·요청' : '장애·오류', it.status, it.title, it.symptom, it.cause_action,
    it.first_seen, it.last_seen, it.n, (it.sources || []).map((s) => `${s.d} ${s.who}`).join(' / ')].map(cell).join(','));
  const blob = new Blob(['﻿' + [head.map(cell).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `기술이슈_${new Date().toISOString().slice(0, 10)}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function issueDialog(it, main) {
  const isEdit = !!it.id;
  const opt = (pairs, v) => pairs.map(([k, l]) => `<option value="${esc(k)}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  modal(isEdit ? `${it.id} 이슈 편집` : '새 기술 이슈 등록', `
    <div class="row2"><label class="field"><span>카테고리</span><select name="cat">${opt(ISSUE_CATS, it.cat || 'pos')}</select></label>
      <label class="field"><span>유형</span><select name="type">${opt([['e', '장애·오류'], ['r', '기능 제약·요청']], it.type || 'e')}</select></label></div>
    <div class="row2"><label class="field"><span>상태</span><select name="status">${opt(Object.keys(ISSUE_ST).map((k) => [k, k]), it.status || '진행')}</select></label>
      <label class="field"><span>검색어 <small>(쉼표로 구분, 다른 표현·모델명)</small></span><input type="text" name="keywords" value="${esc(it.keywords || '')}" placeholder="예: 키오스크,멈춤,먹통"></label></div>
    <label class="field"><span>제목</span><input type="text" name="title" required maxlength="120" value="${esc(it.title || '')}" placeholder="한 줄로 요약 (예: ED-754 커널 업데이트 중 먹통)"></label>
    <label class="field"><span>증상</span><textarea name="symptom" rows="3">${esc(it.symptom || '')}</textarea></label>
    <label class="field"><span>원인·조치</span><textarea name="cause_action" rows="3">${esc(it.cause_action || '')}</textarea></label>
    ${isEdit ? '' : '<p class="hint">출처에는 오늘 날짜와 등록자 이름이 남습니다.</p>'}`,
  async (v) => {
    const row = { cat: v.cat, type: v.type, status: v.status, keywords: v.keywords.trim(), title: v.title.trim(), symptom: v.symptom.trim(), cause_action: v.cause_action.trim(), updated_at: new Date().toISOString() };
    if (isEdit) {
      const { error } = await sb.from('tech_issues').update(row).eq('id', it.id); if (error) throw error;
      Object.assign(it, row); st.isOpen = it.id; toast('저장했습니다.');
    } else {
      const max = (issueCache || []).reduce((m, x) => Math.max(m, parseInt(String(x.id).replace(/\D/g, ''), 10) || 0), 0);
      const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      Object.assign(row, { id: 'I' + String(max + 1).padStart(3, '0'), sources: [{ d: today, team: '본사', who: me.contact_name || me.email }], first_seen: today, last_seen: today, n: 1 });
      const { error } = await sb.from('tech_issues').insert(row); if (error) throw error;
      issueCache = [row, ...(issueCache || [])]; Object.assign(st, { isOpen: row.id, isQ: '', isCat: '전체', isType: '', isSt: '' }); toast(`${row.id} 이슈를 등록했습니다.`);
    }
    viewIssues(main);
  }, isEdit ? '저장' : '등록', true);
}
// ── 영업일지 반자동 등록: PDF/텍스트에서 기술 관련 줄만 골라 기존 이슈에 붙이거나 새로 등록 ──
const DIARY_SIG = /오류|에러|error|장애|안\s?됨|안\s?되|불가|미지원|멈춤|멈춰|먹통|다운|튕|재부팅|누락|지연|실패|중복|이중|망취소|취소\s?안|끊김|버그|연동|업데이트|버전|패치|펌웨어|개발|요청|개선|건의|추가\s?필요|문제|민원|불만|인식\s?안|호환/i;
const DIARY_CAT = [['fuel', /주유|충전소|주유기/], ['connect', /커넥트|플레이스|네이버/], ['easy', /QR|간편|카카오페이|페이코|제로페이|삼성페이|애플페이/i], ['pos', /이지포스|EasyPOS|키오스크|오더|포스|POS/i],
  ['dev', /단말|리더기|프린터|서명패드|IC|MSR/i], ['data', /전문|매출\s?전송|정산|대사/], ['api', /API|연동|외부/i], ['sec', /보안|인증|인증서|암호/], ['pay', /승인|취소|할부|카드/]];
function diaryLines(pages) {
  const out = [];
  for (const items of pages.filter(Boolean)) {
    const rows = [];
    items.slice().sort((a, b) => a.y - b.y || a.x - b.x).forEach((it) => {
      const r = rows.find((x) => Math.abs(x.y - it.y) < 3); if (r) r.items.push(it); else rows.push({ y: it.y, items: [it] });
    });
    rows.forEach((r) => out.push(r.items.sort((a, b) => a.x - b.x).map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim()));
  }
  return out;
}
function diaryPick(lines) {
  // 줄바꿈으로 잘린 문장을 다시 잇기 (글머리표로 시작하는 줄에서 새 문단)
  const MK = /^([-•·▶▷■□○●◦※✓*]|\(\d+\)|\d+[.)]|[①-⑳]|[A-Z]\.)\s*/;
  const paras = [];
  lines.map((l) => l.replace(/^(주요|내용|공유|기타|[가-힣])\s+(?=[-•✓(①-⑳])/, '').trim()).filter(Boolean).forEach((l) => {
    const last = paras[paras.length - 1];
    if (MK.test(l) || !last || last.length > 260 || (l.match(/\d[\d,]*/g) || []).length >= 4) paras.push(l); else paras[paras.length - 1] = last + ' ' + l;
  });
  const seen = new Set();
  return paras.map((l) => l.replace(MK, '').replace(/^[\s\-•·]+/, '').replace(/\s*Ver\.\s*\d{6,}.*$/, '').trim())
    .filter((l) => l.length >= 12 && l.length <= 400 && DIARY_SIG.test(l) && (l.match(/\d[\d,]*/g) || []).length < 6)
    .filter((l) => { const k = l.replace(/\s/g, ''); if (seen.has(k)) return false; seen.add(k); return true; });
}
async function diaryIntake(file, main) {
  let lines;
  try {
    if (/\.pdf$/i.test(file.name)) { const doc = await loadPdfBytes(new Uint8Array(await file.arrayBuffer())); lines = diaryLines(await pdfTextItems(doc)); }
    else lines = (await file.text()).split(/\r?\n/);
  } catch (e) { return fail(e); }
  const cand = diaryPick(lines);
  if (!cand.length) return toast('기술 이슈로 보이는 줄을 찾지 못했습니다. (글자가 이미지인 PDF는 읽을 수 없습니다)');
  const all = issueCache || [];
  const codes = (t) => new Set((String(t).toUpperCase().match(/[A-Z]{0,4}-?\d{3,}[A-Z]*/g) || []).map((c) => c.replace('-', '')).filter((c) => /[A-Z]/.test(c) || c.length >= 4));
  const ib = all.map((x) => ({ x, b: bigrams(`${x.title} ${x.keywords} ${x.symptom}`), t: bigrams(x.title), c: codes(`${x.title} ${x.keywords} ${x.symptom}`) }));
  const props = cand.map((l) => {
    const mine = bigrams(l), mc = codes(l);
    const sims = ib.map(({ x, b, t, c }) => {
      let m = 0, mt = 0; mine.forEach((g) => { if (b.has(g)) m++; }); t.forEach((g) => { if (mine.has(g)) mt++; });
      const s = Math.max(m / Math.max(1, mine.size), mt / Math.max(1, t.size) * 0.9) + ([...mc].some((k) => c.has(k)) ? 0.3 : 0);
      return { x, s: Math.min(1, s) }; })
      .filter((r) => r.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3);
    const strong = /오류|에러|장애|안\s?됨|안\s?되|불가|미지원|멈|먹통|누락|실패|중복|이중|요청|개선|건의/.test(l);
    return { l, sims, act: sims[0]?.s >= 0.5 ? sims[0].x.id : strong ? 'new' : 'skip' };
  });
  const m8 = String(file.name).match(/(20\d{2})[.\-_]?(\d{2})[.\-_]?(\d{2})/) || String(file.name).match(/(?:^|\D)(\d{2})(\d{2})(\d{2})(?:\D|$)/);
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const d0 = m8 ? `${m8[1].length === 2 ? '20' + m8[1] : m8[1]}-${m8[2]}-${m8[3]}` : today;
  const who0 = (String(file.name).replace(/\.[^.]+$/, '').match(/[가-힣]{2,4}(?=\s*(?:매니저|과장|대리|차장|부장|팀장)?\s*$)/) || [])[0] || '';
  const opt = (p) => `<option value="skip" ${p.act === 'skip' ? 'selected' : ''}>건너뛰기</option><option value="new" ${p.act === 'new' ? 'selected' : ''}>＋ 새 이슈로 등록</option>${p.sims.map((r) => `<option value="${esc(r.x.id)}" ${p.act === r.x.id ? 'selected' : ''}>${esc(r.x.id)} ${esc(r.x.title.slice(0, 40))} (${Math.round(r.s * 100)}%)</option>`).join('')}`;
  modal(`영업일지에서 이슈 가져오기 · ${cand.length}줄`, `
    <p class="hint">기술 관련으로 보이는 줄만 골랐습니다. 줄마다 <b>기존 이슈에 이력 추가</b> / <b>새 이슈 등록</b> / <b>건너뛰기</b>를 고르세요. 비슷한 기존 이슈는 일치율 순으로 보여 줍니다.</p>
    <div class="row2"><label class="field"><span>일지 날짜</span><input type="date" name="d" value="${esc(d0)}" required></label>
      <label class="field"><span>작성자</span><input type="text" name="who" value="${esc(who0)}" placeholder="예: 노기영" required></label></div>
    <div class="di-list">${props.map((p, i) => `<div class="di-row ${p.act === 'skip' ? 'skip' : ''}"><p>${esc(p.l)}</p>
      <select name="a_${i}" data-di>${opt(p)}</select>${p.sims[0] && p.act !== p.sims[0].x.id ? `<em>비슷: ${esc(p.sims[0].x.id)} ${Math.round(p.sims[0].s * 100)}%</em>` : ''}</div>`).join('')}</div>`,
  async (v) => {
    const d = v.d, who = v.who.trim(), src = { d, team: me.team || '채널영업', who };
    let add = 0, made = 0;
    const max0 = all.reduce((m, x) => Math.max(m, parseInt(String(x.id).replace(/\D/g, ''), 10) || 0), 0); let max = max0;
    for (let i = 0; i < props.length; i++) {
      const a = v['a_' + i], l = props[i].l; if (!a || a === 'skip') continue;
      if (a === 'new') {
        const cat = (DIARY_CAT.find(([, re]) => re.test(l)) || ['pay'])[0];
        const row = { id: 'I' + String(++max).padStart(3, '0'), cat, type: /요청|개선|건의|미지원|불가|필요/.test(l) ? 'r' : 'e', status: '진행', title: l.slice(0, 120), symptom: l, cause_action: '', keywords: '',
          sources: [src], first_seen: d, last_seen: d, n: 1, updated_at: new Date().toISOString() };
        const { error } = await sb.from('tech_issues').insert(row); if (error) throw error;
        all.unshift(row); made++;
      } else {
        const it = all.find((x) => x.id === a); if (!it) continue;
        const srcs = it.sources || [];
        if (srcs.some((s) => s.d === d && s.who === who)) continue;
        const upd = { sources: [...srcs, src], n: (it.n || 0) + (srcs.some((s) => s.d === d) ? 0 : 1),
          last_seen: d > it.last_seen ? d : it.last_seen, first_seen: d < it.first_seen ? d : it.first_seen, updated_at: new Date().toISOString() };
        const { error } = await sb.from('tech_issues').update(upd).eq('id', it.id); if (error) throw error;
        Object.assign(it, upd); add++;
      }
    }
    issueCache = all; toast(`이력 추가 ${add}건 · 새 이슈 ${made}건을 반영했습니다.`); viewIssues(main);
  }, '반영', true);
  document.querySelectorAll('[data-di]').forEach((s) => s.onchange = () => s.closest('.di-row').classList.toggle('skip', s.value === 'skip'));
}
let issueCache = null;
async function viewIssues(main) {
  if (!issueCache) {
    const { data, error } = await sb.from('tech_issues').select('*').order('last_seen', { ascending: false }).limit(5000);
    if (error) { main.innerHTML = '<div class="card empty">기술 이슈를 쓰려면 데이터베이스 변경(v13_tech_issues.sql)을 먼저 적용해야 합니다.</div>'; return; }
    issueCache = data;
  }
  const all = issueCache;
  const q = st.isQ, terms = q ? issueTerms(q) : [];
  let scored = all.map((it) => ({ it, sc: terms.length ? issueScore(it, terms) : 1 })).filter((x) => x.sc > 0);
  if (terms.length && scored.length) { const top = Math.max(...scored.map((x) => x.sc)); scored = scored.filter((x) => x.sc >= top * 0.45); } // 관련도 낮은 건 제외
  const perFrom = st.isPer ? new Date(Date.now() - ({ '6m': 182, '1y': 365 }[st.isPer] || 0) * 864e5).toISOString().slice(0, 10) : '';
  const perOk = (it) => !st.isPer || (st.isPer === 'old' ? it.last_seen < '2025-01-01' : it.last_seen >= perFrom);
  const pass = (it, skip = '') => perOk(it) && (skip === 'cat' || st.isCat === '전체' || it.cat === st.isCat) && (skip === 'type' || !st.isType || it.type === st.isType) && (skip === 'st' || !st.isSt || it.status === st.isSt);
  const list = scored.filter((x) => pass(x.it)).sort((a, b) => q ? b.sc - a.sc : st.isSort === 'freq' ? (b.it.n - a.it.n) || b.it.last_seen.localeCompare(a.it.last_seen) : b.it.last_seen.localeCompare(a.it.last_seen));
  const cntCat = (c) => scored.filter((x) => pass(x.it, 'cat') && (c === '전체' || x.it.cat === c)).length;
  const cntSt = (v) => scored.filter((x) => pass(x.it, 'st') && (!v || x.it.status === v)).length;
  const cntType = (v) => scored.filter((x) => pass(x.it, 'type') && (!v || x.it.type === v)).length;
  const show = list.slice(0, st.isAll ? 1000 : 50);
  const words = terms.flatMap((t) => [t.w, ...t.syn]).filter((w) => w.length > 1).sort((a, b) => b.length - a.length);
  const mark = (t) => { const e = esc(t); if (!words.length) return e; const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi'); return e.replace(re, '<mark>$1</mark>'); };
  const first = all.reduce((m, x) => x.first_seen < m ? x.first_seen : m, '9999'), last = all.reduce((m, x) => x.last_seen > m ? x.last_seen : m, '0');
  const ymd = (d) => String(d || '').slice(2).replace(/-/g, '.');
  const row = (it) => {
    const open = st.isOpen === it.id;
    const srcs = (it.sources || []).slice().sort((a, b) => b.d.localeCompare(a.d));
    return `<article class="iss-row ${open ? 'open' : ''}" data-iid="${esc(it.id)}">
      <button type="button" class="iss-row-h" aria-expanded="${open}">
        <span class="iss-bar ${it.type}"></span>
        <span class="iss-row-main">
          <span class="iss-row-meta"><span class="iss-cat c-${esc(it.cat)}">${esc(ISSUE_CAT[it.cat] || it.cat)}</span><span class="iss-kind ${it.type}">${it.type === 'r' ? '기능 제약·요청' : '장애·오류'}</span></span>
          <span class="iss-row-title">${mark(it.title)}</span>
          ${open ? '' : `<span class="iss-row-sym">${mark(it.symptom)}</span>`}
        </span>
        <span class="iss-row-side"><span class="iss-st ${ISSUE_ST[it.status] || ''}">${esc(it.status)}</span>
          <span class="iss-when" title="마지막 언급 ${esc(it.last_seen)}">${ymd(it.last_seen)}</span><span class="iss-n" title="언급된 주차 수">${it.n}회</span></span>
      </button>
      ${open ? `<div class="iss-detail">
        <div class="iss-blocks">
          <section><h4>증상</h4><p>${mark(it.symptom) || '-'}</p></section>
          <section class="act"><h4>원인 · 조치</h4><p>${mark(it.cause_action) || '-'}</p></section>
        </div>
        <h4 class="iss-h">언급 이력 <em>${srcs.length}건 · ${ymd(it.first_seen)} ~ ${ymd(it.last_seen)}</em></h4>
        <ul class="iss-tl">${srcs.map((s) => `<li><b>${ymd(s.d)}</b><span>${esc(s.who)}</span><i>${esc(s.team)}</i></li>`).join('')}</ul>
        ${(() => { const sim = issueSimilar(it, all); return sim.length ? `<h4 class="iss-h">비슷한 이슈</h4><div class="iss-sim">${sim.map((x) => `<button type="button" data-goto="${esc(x.id)}"><span class="iss-cat c-${esc(x.cat)}">${esc(ISSUE_CAT[x.cat] || x.cat)}</span>${esc(x.title)}<span class="iss-st ${ISSUE_ST[x.status] || ''}">${esc(x.status)}</span></button>`).join('')}</div>` : ''; })()}
        <div class="iss-foot"><span>${esc(it.id)}</span>${it.keywords ? `<span>검색어: ${esc(it.keywords)}</span>` : ''}
          ${isSuper() ? `<span class="iss-admin"><span class="lbl">상태 변경</span>${Object.keys(ISSUE_ST).map((k) => `<button type="button" class="${it.status === k ? 'on' : ''}" data-setst="${k}">${k}</button>`).join('')}
            <button type="button" class="link" data-iedit="${esc(it.id)}">편집</button><button type="button" class="link danger" data-idel="${esc(it.id)}">삭제</button></span>` : ''}</div>
      </div>` : ''}
    </article>`;
  };
  const stat = (k, label, n, on, cls = '') => `<button type="button" class="iss-stat ${cls} ${on ? 'on' : ''}" data-stat="${k}"><b>${n}</b><span>${label}</span></button>`;
  main.innerHTML = `<div class="iss">
    <div class="iss-head">
      <div><h2>기술 이슈</h2><p>주간 영업일지에서 모은 기술 이슈·기능 제약 · ${ymd(first)} ~ ${ymd(last)} · 본사 전용</p></div>
      <div class="iss-acts">
        <button type="button" class="btn small ghost" id="isCsv" title="지금 보이는 조건의 이슈를 엑셀(CSV)로 받기">엑셀로 받기</button>
        ${isSuper() ? `<label class="btn small ghost" title="정리된 이슈 파일(.json)을 올리면 같은 번호는 덮어쓰고 새 번호는 추가합니다">파일 올리기<input type="file" id="isImp" accept=".json" hidden></label>
        <label class="btn small ghost" title="주간 영업일지(PDF·텍스트)를 올리면 기술 관련 줄을 골라 기존 이슈에 붙이거나 새로 등록합니다">영업일지 넣기<input type="file" id="isDiary" accept=".pdf,.txt" hidden></label>
        <button type="button" class="btn small primary" id="isAdd">＋ 이슈 등록</button>` : ''}
      </div>
    </div>
    <form class="iss-search" id="isf"><span class="ico" aria-hidden="true">${ico('search')}</span>
      <input type="search" name="q" value="${esc(q)}" placeholder="띄어쓰기 없이도 검색 (예: 카드단말기, Npay connect, 주유기 연동)" autocomplete="off">
      ${q ? '<button type="button" class="iss-x" id="isClr" aria-label="검색 지우기">✕</button>' : ''}<button class="btn primary">검색</button></form>
    ${q ? '' : `<div class="iss-pop"><span>자주 나오는 키워드</span>${issuePopular(all).map((w) => `<button type="button" data-kw="${esc(w)}">${esc(w)}</button>`).join('')}</div>`}
    <div class="iss-stats">
      ${stat('all', q ? '검색 결과' : '전체 이슈', cntType(''), !st.isType && !st.isSt)}
      ${stat('e', '장애·오류', cntType('e'), st.isType === 'e', 'e')}
      ${stat('r', '기능 제약·요청', cntType('r'), st.isType === 'r', 'r')}
      ${stat('ing', '진행 중', cntSt('진행'), st.isSt === '진행', 'ing')}
    </div>
    <div class="iss-body">
      <nav class="iss-cats">${['전체', ...ISSUE_CATS.map(([k]) => k)].map((c) => `<button type="button" class="${st.isCat === c ? 'on' : ''} ${cntCat(c) ? '' : 'zero'}" data-ic="${c}"><i class="dot c-${c}"></i><span>${c === '전체' ? '전체' : esc(ISSUE_CAT[c])}</span><em>${cntCat(c)}</em></button>`).join('')}</nav>
      <section class="iss-main">
        <div class="iss-tool">
          <div class="iss-chips">${['', ...Object.keys(ISSUE_ST)].map((v) => `<button type="button" class="${st.isSt === v ? 'on' : ''} ${cntSt(v) ? '' : 'zero'}" data-ist="${v}">${v || '모든 상태'} <em>${cntSt(v)}</em></button>`).join('')}</div>
          <div class="iss-sort"><select id="isPer" aria-label="기간">${[['', '전체 기간'], ['6m', '최근 6개월'], ['1y', '최근 1년'], ['old', '2024년 이전']].map(([v, l]) => `<option value="${v}" ${(st.isPer || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>${q ? '<span>관련도순</span>' : [['recent', '최근순'], ['freq', '자주 나온 순']].map(([v, l]) => `<button type="button" class="${(st.isSort || 'recent') === v ? 'on' : ''}" data-iso="${v}">${l}</button>`).join('')}</div>
        </div>
        <p class="iss-count">${q ? `"<b>${esc(q)}</b>" 관련 ` : ''}<b>${list.length}</b>건${st.isCat !== '전체' ? ` · ${esc(ISSUE_CAT[st.isCat])}` : ''}</p>
        <div class="iss-list">${show.length ? show.map(({ it }) => row(it)).join('') : `<div class="iss-empty">${q ? '찾는 이슈가 없습니다. 다른 표현으로 검색해 보세요.' : '조건에 맞는 이슈가 없습니다.'}</div>`}</div>
        ${list.length > show.length ? `<button class="btn iss-more" id="isMore">${list.length - show.length}건 더 보기</button>` : ''}
      </section>
    </div></div>`;
  main.querySelector('#isf').onsubmit = (e) => { e.preventDefault(); Object.assign(st, { isQ: cleanQ(e.target.q.value), isOpen: null, isAll: false }); render(); };
  const clr = main.querySelector('#isClr'); if (clr) clr.onclick = () => { st.isQ = ''; render(); };
  main.querySelectorAll('[data-ic]').forEach((b) => b.onclick = () => { Object.assign(st, { isCat: b.dataset.ic, isOpen: null, isAll: false }); render(); });
  main.querySelectorAll('[data-stat]').forEach((b) => b.onclick = () => {
    const k = b.dataset.stat;
    if (k === 'all') Object.assign(st, { isType: '', isSt: '' });
    else if (k === 'ing') st.isSt = st.isSt === '진행' ? '' : '진행';
    else st.isType = st.isType === k ? '' : k;
    st.isOpen = null; render();
  });
  main.querySelectorAll('[data-ist]').forEach((b) => b.onclick = () => { st.isSt = b.dataset.ist; st.isOpen = null; render(); });
  main.querySelector('#isPer').onchange = (e) => { st.isPer = e.target.value; st.isOpen = null; render(); };
  main.querySelectorAll('[data-iso]').forEach((b) => b.onclick = () => { st.isSort = b.dataset.iso; render(); });
  const mo = main.querySelector('#isMore'); if (mo) mo.onclick = () => { st.isAll = true; render(); };
  main.querySelectorAll('[data-kw]').forEach((b) => b.onclick = () => { Object.assign(st, { isQ: b.dataset.kw, isOpen: null, isAll: false }); render(); });
  main.querySelectorAll('[data-goto]').forEach((b) => b.onclick = () => {
    Object.assign(st, { isQ: '', isCat: '전체', isType: '', isSt: '', isAll: true, isOpen: b.dataset.goto });
    viewIssues(main).then(() => main.querySelector(`.iss-row[data-iid="${b.dataset.goto}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  });
  main.querySelector('#isCsv').onclick = () => issueCsv(list.map((x) => x.it));
  const add = main.querySelector('#isAdd'); if (add) add.onclick = () => issueDialog({}, main);
  main.querySelectorAll('[data-iedit]').forEach((b) => b.onclick = () => issueDialog(all.find((x) => x.id === b.dataset.iedit), main));
  main.querySelectorAll('[data-setst]').forEach((b) => b.onclick = async () => {
    const id = b.closest('.iss-row').dataset.iid, status = b.dataset.setst;
    const { error } = await sb.from('tech_issues').update({ status, updated_at: new Date().toISOString() }).eq('id', id);
    if (error) return fail(error);
    const it = all.find((x) => x.id === id); if (it) it.status = status;
    toast(`상태를 '${status}'(으)로 바꿨습니다.`); const y = window.scrollY; viewIssues(main).then(() => window.scrollTo(0, y));
  });
  main.querySelectorAll('[data-idel]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.idel; if (!confirm(`${id} 이슈를 삭제할까요? 되돌릴 수 없습니다.`)) return;
    const { error } = await sb.from('tech_issues').delete().eq('id', id);
    if (error) return fail(error);
    issueCache = all.filter((x) => x.id !== id); st.isOpen = null; toast('삭제했습니다.'); viewIssues(main);
  });
  const dia = main.querySelector('#isDiary'); if (dia) dia.onchange = () => { const f = dia.files[0]; dia.value = ''; if (f) diaryIntake(f, main); };
  const imp = main.querySelector('#isImp');
  if (imp) imp.onchange = async () => {
    const f = imp.files[0]; if (!f) return;
    try {
      const rows = JSON.parse(await f.text());
      if (!Array.isArray(rows) || !rows.every((r) => r.id && r.cat && r.title)) throw new Error('이슈 파일 형식이 아닙니다.');
      for (let i = 0; i < rows.length; i += 100) {
        const { error } = await sb.from('tech_issues').upsert(rows.slice(i, i + 100).map((r) => ({ ...r, updated_at: new Date().toISOString() })));
        if (error) throw error;
      }
      toast(`이슈 ${rows.length}건을 반영했습니다.`); issueCache = null; render();
    } catch (e) { fail(e); }
  };
  main.querySelectorAll('.iss-row-h').forEach((b) => b.onclick = () => {
    const id = b.closest('.iss-row').dataset.iid; st.isOpen = st.isOpen === id ? null : id;
    const y = window.scrollY; viewIssues(main).then(() => window.scrollTo(0, y));
  });
}

function agencySelect() {
  if (!isAdmin()) return '';
  return `<select id="agSel" class="ag-search">${agencies.map((a) => `<option value="${esc(a.code)}" ${a.code === st.agency ? 'selected' : ''}>${esc(a.code)} · ${esc(a.name)}</option>`).join('')}</select>`;
}
function bindAgencySelect(root) {
  const s = root.querySelector('#agSel');
  if (s) s.onchange = () => { st.agency = s.value; render(); };
}

async function readMap(postIds) {
  if (!postIds.length) return { mine: {}, others: {} };
  const { data } = await sb.from('post_reads').select('post_id,user_id,read_at').in('post_id', postIds);
  const mine = {}, others = {};
  (data || []).forEach((r) => {
    if (r.user_id === me.id) mine[r.post_id] = r.read_at;
    else if (!others[r.post_id] || others[r.post_id] < r.read_at) others[r.post_id] = r.read_at;
  });
  return { mine, others };
}

const Q_TOPICS = ['정산','계약','기술','장비','개설','기타'];
const Q_ACTIVE = ['접수','확인','처리 중','유관부서 확인 중'];
const Q_STATES = [...Q_ACTIVE,'답변 완료','종결'];
const qOptions = (values, selected) => values.map(x => `<option ${x===selected?'selected':''}>${esc(x)}</option>`).join('');
const qToday = () => new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Seoul'});
function questionLabel(p) {
  const active = Q_ACTIVE.includes(p.question_state);
  const due = active && p.question_due;
  return `<span class="badge ${active?'need':'ok'}">${esc(p.question_state||'접수')}</span>
    <span class="muted">${esc(p.question_topic||'기타')}${due?' · '+esc(due)+(due<qToday()?' 기한 경과':' 처리 예정'):''}</span>`;
}
function questionPanel(p,notes) {
  if (p.kind!=='question') return '';
  const owner=agencies.find(a=>a.code===p.agency_code)?.manager_id;
  const states=p.question_state==='답변 완료'||p.question_state==='종결' ? [...Q_ACTIVE,'답변 완료','종결'] : Q_ACTIVE;
  return `<div class="bar">${questionLabel(p)}${isAdmin()?'<small>'+(!owner?'총관리자 직접':owner===me.id?'내 담당':'배정된 문의')+'</small>':''}</div>
    ${!isAdmin()?'<p class="hint">추가 질문은 아래 댓글로 남겨 주세요. 종결된 문의도 다시 접수됩니다.</p>':`
    <form class="bar" id="qState"><label>처리 상태 <select name="state">${qOptions(states,p.question_state)}</select></label>
      <label>처리 예정일 <input type="date" name="due" value="${esc(p.question_due||'')}"></label>
      <button class="btn small">상태 저장</button></form>
    <p class="hint">상태와 처리 예정일은 대리점에 표시됩니다. 본사 답변을 등록하면 답변 완료로 바뀝니다.</p>
    <details class="notice-box"><summary>본사 전용 메모 (${notes.length})</summary>
      ${notes.map(n=>`<p style="white-space:pre-wrap">${esc(n.body)} <small>· ${fmt(n.created_at)} ${n.writer===me.id?'· 내가 작성':''}</small></p>`).join('')}
      <form id="qNote" class="cmt-form"><textarea name="body" maxlength="2000" placeholder="대리점에 보이지 않는 인수인계 내용" required></textarea>
        <button class="btn small">내부 메모 저장</button></form></details>`}`;
}
function bindQuestion(main,p) {
  const state=main.querySelector('#qState');
  if (!state) return;
  const save = (f, action) => {
    f.onsubmit = async e=>{
      e.preventDefault();
      const btn=f.querySelector('button'); btn.disabled=true;
      try {
        await action(form(f)); bustBadges(); toast('저장했습니다.'); render();
      } catch(err) { fail(err); btn.disabled=false; }
    };
  };
  save(state, async v=>{
    let q=sb.from('posts').update({question_state:v.state,question_due:v.due||null})
      .eq('id',p.id).eq('question_state',p.question_state).eq('last_activity',p.last_activity);
    q=p.question_due?q.eq('question_due',p.question_due):q.is('question_due',null);
    const {data,error}=await q.select('id');
    if (error) throw error;
    if (!data?.length) throw new Error('문의가 변경됐습니다. 다시 열어 확인하세요.');
  });
  save(main.querySelector('#qNote'),async v=>{
    if (!v.body.trim()) throw new Error('메모를 입력하세요.');
    const {error}=await sb.from('question_notes').insert({post_id:p.id,body:v.body.trim()});
    if (error) throw error;
  });
  const presets=main.querySelector('#qPreset');
  presets.onchange=()=>{
    if (!presets.value) return;
    const box=main.querySelector('#cf textarea');
    box.setRangeText(presets.value,box.selectionStart,box.selectionEnd,'end');
    box.focus(); presets.value='';
  };
}
function postRow(p, reads, opts = {}) {
  const unread = !reads.mine[p.id] || new Date(reads.mine[p.id]) < new Date(p.last_activity);
  const cmts = p.comments || [];
  const nFiles = p.files?.[0]?.count ?? 0;
  let status = '';
  if (p.kind === 'question') {
    status = `<div style="white-space:normal">${questionLabel(p)}</div>`;
  } else if (isAdmin()) {
    status = reads.others[p.id] ? '<span class="badge ok">대리점 확인</span>' : '<span class="badge gray">미확인</span>';
  }
  return `<div class="item" data-post="${p.id}">
    <span class="badge ${p.kind}">${KIND[p.kind]}</span>
    <div><div class="t">${unread ? '<span class="dot"></span>' : ''}${esc(p.title)}</div>
      <div class="meta">${opts.showAgency ? `<span>${esc(p.agency_code)} · ${esc(agencyName(p.agency_code))}</span>` : ''}
      <span>${esc(p.author_name || '')}</span>${cmts.length ? `<span>댓글 ${cmts.length}</span>` : ''}${nFiles ? `<span>파일 ${nFiles}</span>` : ''}</div></div>
    <div class="right">${status} <div>${fmt(p.last_activity)}</div></div></div>`;
}
function bindPostRows(root) {
  root.querySelectorAll('[data-post]').forEach((el) => el.onclick = () => {
    const p = el.dataset.post; st.postId = Number(p);
    if (el.dataset.agency) st.agency = el.dataset.agency;
    render();
  });
}

function searchBox(ph) {
  return `<form class="sbox" id="sbox"><input type="search" name="q" placeholder="${esc(ph)}" value="${esc(st.q)}"></form>`;
}
function bindSearchBox(root) {
  const f = root.querySelector('#sbox');
  if (f) f.onsubmit = (e) => { e.preventDefault(); st.q = cleanQ(f.q.value); st.questionPage=0; render(); };
}

// ---------------- 게시판 ----------------
async function viewBoard(main) {
  if (!st.agency) { main.innerHTML = `<div class="empty">${isManager() ? '배정된 담당 대리점이 없습니다. 총관리자에게 배정을 요청하세요.' : '등록된 대리점이 없습니다. [대리점 관리]에서 먼저 추가하세요.'}</div>`; return; }
  let q = sb.from('posts').select('*, comments(author_role,created_at), files(count)').eq('agency_code', st.agency)
    .order('last_activity', { ascending: false }).limit(200);
  if (st.filter !== 'all') q = q.eq('kind', st.filter);
  if (st.q) { const k = pgq(st.q); q = q.or(`title.ilike.%${k}%,body.ilike.%${k}%`); }
  const { data: posts, error } = await q; if (error) throw error;
  const reads = await readMap(posts.map((p) => p.id));
  main.innerHTML = `
    <div class="bar">${isAdmin() ? agencySelect() : `<h2>1:1 문의 <small class="muted">${esc(agencyName(st.agency))}</small></h2>`}
      <div class="chips">${[['all', '전체'], ['notice', '공지'], ['file', '자료'], ['question', '문의']].map(([k, l]) => `<button class="chip ${st.filter === k ? 'on' : ''}" data-f="${k}">${l}</button>`).join('')}</div>
      ${searchBox('제목·내용 검색')}
      <div class="grow"></div><button class="btn primary" id="new">${isAdmin() ? '새 글 · 자료 올리기' : '문의하기'}</button></div>
    <div class="card list">${posts.length ? posts.map((p) => postRow(p, reads)).join('') : `<div class="empty">${st.q ? '검색 결과가 없습니다.' : '아직 글이 없습니다.'}</div>`}</div>`;
  bindAgencySelect(main); bindPostRows(main); bindSearchBox(main);
  main.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { st.filter = b.dataset.f; render(); });
  main.querySelector('#new').onclick = () => { st.compose = true; render(); };
}

// 관리자: 전 대리점 최근 문의
async function viewInbox(main) {
  const page=st.questionPage||0, filter=st.questionFilter||'전체';
  let iq = sb.from('posts').select('*, comments(author_role,created_at), files(count)',{count:'exact'})
    .eq('kind','question').order('last_activity',{ascending:false}).order('id',{ascending:false}).range(page*50,page*50+49);
  if (filter==='기한 경과' || filter==='답변 필요') iq=iq.in('question_state',Q_ACTIVE);
  if (filter==='기한 경과') iq=iq.lt('question_due',qToday());
  if (Q_STATES.includes(filter)) iq=iq.eq('question_state',filter);
  if (st.questionTopic) iq=iq.eq('question_topic',st.questionTopic);
  if (st.questionMine) {
    const codes=agencies.filter(a=>a.manager_id===me.id || (isSuper()&&!a.manager_id)).map(a=>a.code);
    iq=codes.length?iq.in('agency_code',codes):iq.is('agency_code',null);
  }
  if (st.q) { const k = pgq(st.q); iq = iq.or(`title.ilike.%${k}%,body.ilike.%${k}%`); }
  const { data: posts, count, error } = await iq;
  if (error) throw error;
  const reads = await readMap(posts.map((p) => p.id));
  main.innerHTML = `<div class="bar"><h2>최근 문의 · ${Number(count||0)}건</h2>${searchBox('문의 검색')}<div class="grow"></div>
    <button class="btn primary" id="new">새 글 · 자료 올리기</button></div>
    <details class="card" style="padding:12px;margin-bottom:12px" id="qMetrics"><summary>담당자별 문의 현황 · 최근 30일 접수 기준</summary><div style="overflow:auto"></div></details>
    <div class="bar"><label><input id="qMine" type="checkbox" ${st.questionMine?'checked':''}> 내 담당</label>
    <select id="qTopic" aria-label="문의 유형"><option value="">모든 유형</option>${qOptions(Q_TOPICS,st.questionTopic)}</select>
    <div class="chips" style="flex-wrap:wrap">${['전체','답변 필요','기한 경과',...Q_STATES].map(x=>`<button class="chip ${x===filter?'on':''}" data-qfilter="${esc(x)}">${esc(x)}</button>`).join('')}</div></div>
    <div class="bar">${page?'<button class="btn small" id="qPrev">이전</button>':''}${count>(page+1)*50?'<button class="btn small" id="qNext">다음</button>':''}</div>
    <div class="card list">${posts.length ? posts.map((p) => postRow(p, reads, { showAgency: true }).replace('<div class="item"', `<div class="item" data-agency="${esc(p.agency_code)}"`)).join('') : `<div class="empty">${st.q ? '검색 결과가 없습니다.' : '들어온 문의가 없습니다.'}</div>`}</div>`;
  const metrics=main.querySelector('#qMetrics');
  metrics.ontoggle=async()=>{
    if (!metrics.open) return;
    const box=metrics.querySelector('div');
    box.textContent='불러오는 중…';
    const [stats,people]=await Promise.all([sb.rpc('question_metrics'),sb.from('profiles').select('id,contact_name').in('role',['admin','manager'])]);
    if (stats.error || people.error) { box.textContent='집계를 불러오지 못했습니다.'; return; }
    const names=new Map(people.data.map(x=>[x.id,x.contact_name]));
    box.innerHTML=stats.data.length?`<p class="hint">목록 필터와 무관한 현재 담당자 기준입니다. 평균 첫 답변 시간은 답변이 있는 문의만 계산합니다.</p>
      <table class="tbl"><thead><tr><th>담당자</th><th>접수</th><th>답변 필요</th><th>기한 경과</th><th>평균 첫 답변</th></tr></thead>
      <tbody>${stats.data.map(r=>`<tr><td>${esc(r.manager_id?names.get(r.manager_id)||'본사 담당자':'총관리자 직접')}</td>
        <td>${Number(r.received)}</td><td>${Number(r.waiting)}</td><td>${Number(r.overdue)}</td>
        <td>${r.first_minutes==null?'—':Number(r.first_minutes)+'분'}</td></tr>`).join('')}</tbody></table>`:'기간 내 문의가 없습니다.';
  };
  const reset=()=>{st.questionPage=0;render();};
  main.querySelector('#qMine').onchange=e=>{st.questionMine=e.target.checked;reset();};
  main.querySelector('#qTopic').onchange=e=>{st.questionTopic=e.target.value;reset();};
  main.querySelectorAll('[data-qfilter]').forEach(b=>b.onclick=()=>{st.questionFilter=b.dataset.qfilter;reset();});
  main.querySelector('#qPrev')?.addEventListener('click',()=>{st.questionPage=page-1;render();});
  main.querySelector('#qNext')?.addEventListener('click',()=>{st.questionPage=page+1;render();});
  bindPostRows(main); bindSearchBox(main);
  main.querySelector('#new').onclick = () => { st.compose = true; render(); };
}

// ---------------- 글 보기 ----------------
async function viewPost(main) {
  const { data: p, error } = await sb.from('posts').select('*').eq('id', st.postId).maybeSingle();
  if (error) throw error;
  if (!p) { st.postId = null; main.innerHTML = '<div class="empty">글을 찾을 수 없습니다.</div>'; return; }
  const [{ data: files }, { data: cmts }] = await Promise.all([
    sb.from('files').select('*').eq('post_id', p.id).order('id'),
    sb.from('comments').select('*').eq('post_id', p.id).order('created_at'),
  ]);
  await sb.from('post_reads').upsert({ post_id: p.id, user_id: me.id, read_at: new Date().toISOString() });
  let readInfo = '';
  if (isAdmin()) {
    const { others } = await readMap([p.id]);
    readInfo = others[p.id] ? ` · <span class="badge ok">대리점 확인 ${fmt(others[p.id])}</span>` : ' · <span class="badge gray">대리점 미확인</span>';
  }
  const notes=isAdmin() && p.kind==='question' ? await sb.from('question_notes').select('*').eq('post_id',p.id).order('id') : {data:[]};
  if (notes.error) throw notes.error;
  const canDelete = isAdmin() || p.author_id === me.id;
  main.innerHTML = `
    <div class="bar"><button class="btn" id="back">← 목록</button><div class="grow"></div>
      ${isSuper() && p.kind === 'question' ? '<button class="btn small" id="toFaq">FAQ로 등록</button> ' : ''}${canDelete ? '<button class="btn danger small" id="del">글 삭제</button>' : ''}</div>
    <div class="card post">
      <span class="badge ${p.kind}">${KIND[p.kind]}</span>
      <h3>${esc(p.title)}</h3>
      <div class="meta">${isAdmin() ? `${esc(p.agency_code)} · ${esc(agencyName(p.agency_code))} · ` : ''}${esc(p.author_name || '')} · ${fmt(p.created_at)}${readInfo}</div>
      ${p.body ? `<div class="body">${esc(p.body)}</div>` : '<div style="height:16px"></div>'}
      ${commonFilesHtml(files)}
      ${questionPanel(p,notes.data)}
      <div class="comments"><h4>댓글 ${cmts?.length || 0}</h4>
        ${(cmts || []).map((c) => `<div class="cmt ${['admin','manager'].includes(c.author_role) ? 'admin' : ''}"><div class="h"><b>${esc(c.author_name || '')}</b>${['admin','manager'].includes(c.author_role) ? '<span class="badge file">담당자</span>' : ''}<span>${fmt(c.created_at)}</span>
          ${(isSuper() || c.author_id === me.id) ? `<a href="#" data-dc="${c.id}" style="margin-left:auto;color:var(--muted)">삭제</a>` : ''}</div><div class="x">${esc(c.body)}</div></div>`).join('')}
        ${isAdmin()&&p.kind==='question'?`<label>자주 쓰는 답변 <select id="qPreset"><option value="">선택 후 수정</option>${qOptions(['확인하신 화면과 발생 시각을 알려 주세요. 개인정보는 가려 주세요.','조치를 완료했습니다. 다시 확인 부탁드립니다.','추가 확인이 필요하시면 이 문의에 댓글을 남겨 주세요.'])}</select></label>`:''}
        <form class="cmt-form" id="cf"><textarea name="body" placeholder="댓글을 입력하세요" required></textarea><button class="btn primary">등록</button></form>
      </div>
    </div>`;
  main.querySelector('#back').onclick = () => { st.postId = null; render(); };
  bindDownloads(main);
  bindQuestion(main,p);
  const tf = main.querySelector('#toFaq');
  if (tf) tf.onclick = () => {
    const ans = (cmts || []).filter((c) => ['admin','manager'].includes(c.author_role)).pop();
    faqDialog({ question: p.title, answer: ans?.body || '', category: '' }, true);
  };
  main.querySelector('#cf').onsubmit = async (e) => {
    e.preventDefault(); const body = form(e.target).body.trim(); if (!body) return;
    const btn=e.target.querySelector('button'); btn.disabled=true;
    const { error } = await sb.from('comments').insert({ post_id: p.id, body });
    if (error) { btn.disabled=false; return fail(error); } bustBadges(); render();
  };
  main.querySelectorAll('[data-dc]').forEach((a) => a.onclick = async (e) => {
    e.preventDefault(); if (!confirm('댓글을 삭제할까요?')) return;
    const { error } = await sb.from('comments').delete().eq('id', a.dataset.dc); if (error) return fail(error); bustBadges(); render();
  });
  const del = main.querySelector('#del');
  if (del) del.onclick = async () => {
    if (!confirm('이 글과 첨부파일을 삭제할까요?')) return;
    if (isAdmin() && files?.length) await sb.storage.from(BUCKET).remove(files.map((f) => f.storage_path));
    const { error } = await sb.from('posts').delete().eq('id', p.id); if (error) return fail(error); bustBadges();
    st.postId = null; toast('삭제했습니다.'); render();
  };
}

function bindDownloads(root) {
  root.querySelectorAll('[data-dl]').forEach((b) => b.onclick = async () => {
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(b.dataset.dl, 120, { download: b.dataset.name });
    if (error) return fail(error);
    window.location.href = data.signedUrl;
  });
  root.querySelectorAll('[data-pv]').forEach((b) => b.onclick = () => openPreview(b.dataset.pv, b.dataset.name));
  hydrateThumbs(root).catch(() => {});
}

// ---------------- 글쓰기 ----------------
async function viewCompose(main) {
  const admin = isAdmin();
  main.innerHTML = `
    <div class="bar"><button class="btn" id="back">← 취소</button><h2>${admin ? '새 글 · 자료 올리기' : '문의하기'}</h2></div>
    <form class="card form-card" id="cf">
      ${admin ? `<label class="field"><span>구분</span><select name="kind"><option value="file">자료</option><option value="notice">공지</option></select></label>
      <div class="field"><span>보낼 대리점 <small>— 여러 곳을 고르면 대리점마다 따로 게시됩니다 (서로 안 보임)</small></span>
        <div style="display:flex;gap:6px;margin-bottom:6px"><button type="button" class="btn small" id="all">전체 선택</button><button type="button" class="btn small" id="none">선택 해제</button></div>
        <div class="agency-pick">${agencies.map((a) => `<label><input type="checkbox" name="ag" value="${esc(a.code)}" ${a.code === st.agency ? 'checked' : ''}> ${esc(a.code)} · ${esc(a.name)}</label>`).join('')}</div></div>` : ''}
      ${admin?'':`<label class="field"><span>문의 유형</span><select name="topic" required><option value="">선택하세요</option>${qOptions(Q_TOPICS)}</select></label>`}
      <label class="field"><span>제목</span><input type="text" name="title" required maxlength="200" autocomplete="off"></label>
      ${admin ? '' : '<div class="faq-suggest" id="fsug" hidden></div>'}
      <label class="field"><span>내용</span><textarea name="body"></textarea></label>
      <label class="field"><span>첨부파일 <small>(여러 개 가능, 파일당 50MB 이하)</small></span><input type="file" name="files" multiple></label>
      <button class="btn primary" id="sub">등록</button><span class="progress" id="prog"></span>
    </form>`;
  main.querySelector('#back').onclick = () => { st.compose = false; render(); };
  if (!admin) bindFaqSuggest(main);
  if (admin) {
    main.querySelector('#all').onclick = () => main.querySelectorAll('.agency-pick label:not([hidden]) [name=ag]').forEach((c) => (c.checked = true));
    main.querySelector('#none').onclick = () => main.querySelectorAll('.agency-pick label:not([hidden]) [name=ag]').forEach((c) => (c.checked = false));
  }
  main.querySelector('#cf').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target; const btn = main.querySelector('#sub'); const prog = main.querySelector('#prog');
    const title = f.title.value.trim(); const body = f.body.value.trim();
    const files = [...f.files.files];
    const targets = admin ? [...f.querySelectorAll('[name=ag]:checked')].map((c) => c.value) : [me.agency_code];
    const kind = admin ? f.kind.value : 'question';
    if (!targets.length) return toast('대리점을 하나 이상 선택하세요.', true);
    if (files.some((x) => x.size > 50 * 1024 * 1024)) return toast('50MB를 넘는 파일이 있습니다.', true);
    btn.disabled = true;
    try {
      let lastId = null;
      for (let i = 0; i < targets.length; i++) {
        const code = targets[i];
        prog.textContent = `${i + 1}/${targets.length} 대리점 게시 중…`;
        const { data: post, error } = await sb.from('posts').insert({ agency_code: code, kind, title, body, ...(admin?{}:{question_topic:f.elements.topic.value}) }).select('id').single();
        if (error) throw error;
        lastId = post.id;
        for (const file of files) await uploadFile(code, post.id, file);
      }
      toast(targets.length > 1 ? `${targets.length}개 대리점에 게시했습니다.` : '등록했습니다.');
      bustBadges(); st.compose = false;
      if (targets.length === 1) { st.agency = targets[0]; st.postId = lastId; }
      render();
    } catch (err) { fail(err); btn.disabled = false; prog.textContent = ''; }
  };
}

async function uploadFile(code, postId, file) {
  const ext = (file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
  const path = `${code}/${crypto.randomUUID()}${ext}`;   // 한글 파일명은 저장 경로에 못 써서 랜덤 이름 사용
  const { error: upErr } = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream' });
  if (upErr) throw upErr;
  const { error } = await sb.from('files').insert({ agency_code: code, post_id: postId, file_name: file.name, storage_path: path, size: file.size });
  if (error) throw error;
}

// ---------------- 자료함 ----------------
async function viewFiles(main) {
  if (!st.agency) { main.innerHTML = `<div class="empty">${isManager() ? '배정된 담당 대리점이 없습니다.' : '등록된 대리점이 없습니다.'}</div>`; return; }
  let fq = sb.from('files').select('*, posts(id,title,kind)').eq('agency_code', st.agency)
    .order('created_at', { ascending: false }).limit(500);
  if (st.q) fq = fq.ilike('file_name', `%${st.q}%`);
  const { data: files, error } = await fq;
  if (error) throw error;
  main.innerHTML = `<div class="bar">${isAdmin() ? agencySelect() : `<h2>내 자료함</h2>`}${searchBox('파일명 검색')}<div class="grow"></div><span style="color:var(--muted);font-size:13px">${files.length}개 파일</span></div>
    <div class="card"><table class="tbl"><thead><tr><th>파일명</th><th>게시글</th><th>올린 날짜</th><th></th></tr></thead><tbody>
    ${files.length ? files.map((f) => `<tr><td>${fileIcon(f.file_name)} ${esc(f.file_name)} <span style="color:var(--muted);font-size:12px">${fmtSize(f.size)}</span></td>
      <td>${f.posts ? `<a href="#" data-goto="${f.posts.id}">${esc(f.posts.title)}</a>` : '-'}</td><td>${fmt(f.created_at)}</td>
      <td style="text-align:right;white-space:nowrap">${pvBtn(f)} <button class="btn small" data-dl="${esc(f.storage_path)}" data-name="${esc(f.file_name)}">다운로드</button></td></tr>`).join('')
      : '<tr><td colspan="4"><div class="empty">자료가 없습니다.</div></td></tr>'}
    </tbody></table></div>`;
  bindAgencySelect(main); bindDownloads(main); bindSearchBox(main);
  main.querySelectorAll('[data-goto]').forEach((a) => a.onclick = (e) => { e.preventDefault(); st.tab = 'board'; st.postId = Number(a.dataset.goto); render(); });
}

// ---------------- 관리자: 가입 승인 ----------------
// ---------------- 담당자 매핑 (총관리자) — 대리점코드 → 담당자·팀 (v33 hq_agency_map) ----------------
// 본사 담당자는 이 표에서 자기 이름인 대리점을, 팀장(hq_leads)은 자기 팀 대리점을 봄. 여기서 고친 줄은 '고정'되어 네이버 정산을 올려도 바뀌지 않음
async function viewHqMap(main) {
  if (!isSuper()) return;
  const [m, l, d, p, prospects, history] = await Promise.all([
    sb.from('hq_agency_map').select('*').order('agency_code'),
    sb.from('hq_leads').select('*').order('team'),
    sb.from('agency_directory').select('code,name'),
    sb.from('profiles').select('id,email,contact_name,role,status').in('role', ['manager', 'admin']),
    sb.from('profiles').select('id,requested_name,contact_name,sales_manager_id,sales_rep').eq('role','prospect'),
    sb.from('sales_transfers').select('*').order('id',{ascending:false}).limit(100),
  ]);
  if (m.error) { main.innerHTML = '<div class="card empty">담당자 매핑을 쓰려면 데이터베이스 변경(v33)을 먼저 적용해야 합니다.</div>'; return; }
  for (const res of [p, prospects, history, d]) if (res.error) throw res.error;
  const staff = (p.data || []).filter(x => x.status==='approved' && x.contact_name && ['admin','manager'].includes(x.role));
  const rows = m.data || [], leads = l.data || [], dir = new Map((d.data || []).map((x) => [String(x.code), x.name]));
  agencies.forEach((a) => { if (!dir.has(String(a.code))) dir.set(String(a.code), a.name); });
  rows.forEach((r) => { if (!dir.has(r.agency_code)) dir.set(r.agency_code, ''); });
  for (const a of agencies) {
    const current = staff.find(x => x.id===a.manager_id);
    const mapped = rows.find(r => r.agency_code===a.code);
    if (!current) continue;
    if (!mapped) rows.push({agency_code:a.code,mgr_name:current.contact_name,team:''});
    else if (mapped.mgr_name!==current.contact_name) mapped.actual=current.contact_name;
  }
  const joined = new Set((p.data || []).filter((x) => x.status === 'approved').map((x) => x.contact_name));
  const mgrTeam = new Map();
  rows.forEach((r) => { if (r.mgr_name && !mgrTeam.has(r.mgr_name)) mgrTeam.set(r.mgr_name, r.team); });

  const teams = [...new Set([...mgrTeam.values(), ...leads.map((x) => x.team), '채널영업1팀', '채널영업2팀'].filter(Boolean))].sort();
  const cnt = (n) => rows.filter((r) => r.mgr_name === n).length;
  const unmapped = [...dir.keys()].filter((c) => !rows.some((r) => r.agency_code === c)).sort((a, b) => Number(a) - Number(b));
  const sel = st.hmSel || '__all';   // '__all' 전체 · '__none' 미지정 · 담당자 이름
  const q = st.hmQ || '';
  const list = sel === '__none' ? unmapped.map((c) => ({ agency_code: c, mgr_name: '', team: '', src_month: '' }))
    : rows.filter((r) => sel === '__all' || r.mgr_name === sel);
  const title = sel === '__all' ? `전체 매핑 ${rows.length}곳` : sel === '__none' ? `담당자 없는 대리점 ${unmapped.length}곳` : `${sel} · ${mgrTeam.get(sel) || ''}`;
  const targets = [...mgrTeam.keys()].sort((a,b)=>a.localeCompare(b));
  if (targets.some(n=>!mgrTeam.get(n))) teams.push('');
  const newRows = (prospects.data || []).sort((a,b)=>Number(!!a.sales_manager_id)-Number(!!b.sales_manager_id));
  const choices = staff.map(u=>`<option value="${esc(u.id)}">${esc(u.contact_name)} · ${esc(u.email)}</option>`).join('');
  async function move(codes, ids, target, team) {
    const dest=staff.find(x=>x.id===target);
    if (!dest || !codes.length && !ids.length) return toast('대상과 받을 담당자를 선택하세요.',true);
    if (!confirm(`기존 ${codes.length}곳, 신규 ${ids.length}곳을 ${dest.contact_name}(${dest.email}) 담당으로 이관할까요? 진행 중 문의와 계약 알림도 함께 넘어갑니다.`)) return;
    const buttons=main.querySelectorAll('#hmGo,#newMove');
    if ([...buttons].some(b=>b.disabled)) return;
    buttons.forEach(b=>b.disabled=true);
    try {
      const {data,error}=await sb.rpc('sales_move',{p_codes:codes,p_prospects:ids,p_target:target,p_team:team || null});
      if (error) throw error;
      toast(data+'곳을 이관했습니다.'); bustBadges(); await boot();
    } finally { buttons.forEach(b=>b.disabled=false); }
  }
  main.innerHTML = `<div class="iss-head"><div><h2>담당자 매핑</h2><p>왼쪽에서 담당자를 고르고, 오른쪽에서 대리점을 체크해 <b>다른 담당자에게 옮기면</b> 됩니다. 이관한 대리점은 정산을 올려도 담당자가 유지됩니다.</p></div></div>
    <details class="card" style="padding:16px;margin-bottom:12px" ${st.hmProspects?'open':''}>
      <summary>신규 대리점 배정·이관 · 미배정 ${newRows.filter(x=>!x.sales_manager_id).length}곳</summary>
      <div class="bar"><input type="search" id="newQ" placeholder="상호·대표자·담당자 찾기"><label><input type="checkbox" id="newAll"> 전체 선택</label></div>
      <div class="agency-pick">${newRows.map(x=>`<label><input type="checkbox" value="${esc(x.id)}" data-prospect> ${esc(x.requested_name)} · ${esc(x.contact_name)} · ${x.sales_manager_id?esc(x.sales_rep):'미배정'}</label>`).join('')||'신규 대리점이 없습니다.'}</div>
      <div class="bar"><select id="newTo"><option value="">받을 담당자</option>${choices}</select><button class="btn primary" id="newMove">배정·이관</button></div>
    </details>
    <details class="card" style="padding:16px;margin-bottom:12px"><summary>최근 이관 기록 100건</summary>
      ${(history.data||[]).map(h=>`<p class="hint">${fmt(h.changed_at)} · ${esc(h.subject)} · ${esc(h.previous_name||'미배정')} → ${esc(h.next_name)} · 처리 ${esc(staff.find(x=>x.id===h.changed_by)?.contact_name||h.changed_by)}</p>`).join('')||'이관 기록이 없습니다.'}
    </details>
    <div class="hm2">
      <aside class="card hm2-side">
        <button type="button" class="hm2-it ${sel === '__all' ? 'on' : ''}" data-hs="__all"><span>전체</span><small>${rows.length}</small></button>
        <button type="button" class="hm2-it warn ${sel === '__none' ? 'on' : ''}" data-hs="__none"><span>담당자 없음</span><small>${unmapped.length}</small></button>
        ${teams.map((t) => { const lead = leads.find((x) => x.team === t); const ms = targets.filter((n) => mgrTeam.get(n) === t);
          return `<div class="hm2-team"><div class="hm2-th"><b>${esc(t||'팀 미지정')}</b>${!t ? '' : lead ? `<button type="button" class="hm2-lead" data-hlead="${esc(t)}" title="팀장: 팀 전체를 봅니다 (눌러서 변경)">팀장 ${esc(lead.name)}</button>` : `<button type="button" class="link small" data-hlead="${esc(t)}">팀장 지정</button>`}</div>
          ${ms.map((n) => `<button type="button" class="hm2-it ${sel === n ? 'on' : ''}" data-hs="${esc(n)}"><span>${esc(n)}${joined.has(n) ? ' <i class="hm2-on" title="사이트 가입함">●</i>' : ''}</span><small>${cnt(n)}</small></button>`).join('') || '<p class="muted small" style="margin:4px 10px">담당자 없음</p>'}</div>`; }).join('')}
        <p class="muted small hm2-legend">● 사이트 가입함</p>
      </aside>
      <section class="card hm2-main">
        <div class="hm2-head"><h3>${esc(title)}</h3><input type="search" id="hmQ" class="ns-search" placeholder="코드·대리점명 찾기" value="${esc(q)}"></div>
        <div class="hm2-bar" style="flex-wrap:wrap"><label class="hm2-all"><input type="checkbox" id="hmAll"> 전체 선택</label>
          <span class="hm2-move" style="flex-wrap:wrap;max-width:100%" hidden><b id="hmN">0</b>곳을 <select id="hmTo" style="max-width:100%"><option value="">— 받을 담당자 —</option>${choices}</select>
          <select id="hmTeam" aria-label="이관 팀"><option value="">기존 담당 팀 자동</option>${teams.map(t=>`<option>${esc(t)}</option>`).join('')}</select>
          <button type="button" class="btn small primary" id="hmGo">옮기기</button></span></div>
        <div class="hm2-list">${list.map((r) => `<label class="hm2-row" data-hm="${esc(r.agency_code)}"><input type="checkbox" class="hm-ck"><span class="hm2-code">${esc(r.agency_code)}</span><span class="hm2-name">${esc(dir.get(r.agency_code) || '')}${r.actual?' · 알림 담당 '+esc(r.actual):''}</span>
            ${sel === '__all' ? `<span class="hm2-who">${esc(r.mgr_name)}</span>` : ''}${r.locked ? '<span class="hm2-lock" title="본사 지정: 정산을 올려도 안 바뀜">고정</span>' : ''}</label>`).join('') || '<p class="muted" style="padding:16px">대리점이 없습니다.</p>'}</div>
      </section>
    </div>`;
  const qi = main.querySelector('#hmQ');
  const filt = () => { st.hmQ = qi.value; const k = qi.value.replace(/\s/g, '').toLowerCase();
    main.querySelectorAll('.hm2-row').forEach((r) => { r.hidden = !!k && !r.textContent.replace(/\s/g, '').toLowerCase().includes(k); }); upd(); };
  const cks = () => [...main.querySelectorAll('.hm2-row:not([hidden]) .hm-ck:checked')].map((c) => c.closest('.hm2-row').dataset.hm);
  const upd = () => { const n = cks().length; main.querySelector('.hm2-move').hidden = !n; main.querySelector('#hmN').textContent = n; };
  liveSearch(qi, filt); filt();
  main.querySelectorAll('.hm-ck').forEach((c) => c.onchange = upd);
  main.querySelector('#hmAll').onchange = (e) => { main.querySelectorAll('.hm2-row:not([hidden]) .hm-ck').forEach((c) => { c.checked = e.target.checked; }); upd(); };
  main.querySelectorAll('[data-hs]').forEach((b) => b.onclick = () => { st.hmSel = b.dataset.hs; st.hmQ = ''; render(); });
  const inputs=()=>[...main.querySelectorAll('[data-prospect]')].filter(x=>!x.parentElement.hidden);
  const search=main.querySelector('#newQ');
  liveSearch(search,()=>{
    main.querySelectorAll('[data-prospect]').forEach(x=>{x.parentElement.hidden=!x.parentElement.textContent.includes(search.value.trim());});
    main.querySelector('#newAll').checked=false;
  });
  main.querySelector('#newAll').onchange=e=>inputs().forEach(x=>x.checked=e.target.checked);
  main.querySelector('#newMove').onclick=()=>move([],inputs().filter(x=>x.checked).map(x=>x.value),main.querySelector('#newTo').value).catch(fail);
  main.querySelector('#hmGo').onclick=()=>move(cks(),[],main.querySelector('#hmTo').value,main.querySelector('#hmTeam').value).catch(fail);
  main.querySelectorAll('[data-hlead]').forEach((b) => b.onclick = () => { const t = b.dataset.hlead, cur = leads.find((x) => x.team === t);
    modal(`${t} 팀장`, `<p class="hint">팀장은 ${esc(t)} 대리점 전체를 봅니다. 이름은 초대할 때 적는 이름과 같아야 합니다.</p>
      <label class="field"><span>팀장 이름</span><input name="name" value="${esc(cur?.name || '')}" autocomplete="off" placeholder="비우면 팀장 지정 해제"></label>`, async (v) => {
      if (cur) { const { error } = await sb.from('hq_leads').delete().eq('name', cur.name); if (error) throw error; }
      const n = String(v.name || '').trim();
      if (n) { const { error } = await sb.from('hq_leads').upsert({ name: n, team: t }); if (error) throw error; }
      toast('저장했습니다.'); render(); }); });
}

async function viewUsers(main) {
  const [{ data: users, error }, dir] = await Promise.all([
    sb.from('profiles').select('*').order('created_at', { ascending: false }),
    isSuper() ? sb.from('agency_directory').select('code,name') : Promise.resolve({ data: [] }),
  ]);
  if (error) throw error;
  // 총관리자: 포털에 아직 없는 대리점도 전사 코드표(agency_directory)에서 골라 연결 → 승인 때 포털 대리점으로 자동 추가
  const have = new Set(agencies.map((a) => a.code));
  const pickList = [...agencies, ...(dir.data || []).filter((d) => !have.has(d.code)).map((d) => ({ code: d.code, name: d.name, fromDir: true }))]
    .sort((x, y) => (Number(x.code) || 1e9) - (Number(y.code) || 1e9) || String(x.code).localeCompare(String(y.code)));
  const opts = (sel) => `<option value="">— 대리점 선택 —</option>` + pickList.map((a) => `<option value="${esc(a.code)}" ${a.code === sel ? 'selected' : ''}>${esc(a.code)} · ${esc(a.name)}</option>`).join('');
  const guess = (u) => pickList.find((a) => a.code === (u.requested_code || '').trim())?.code
    || pickList.find((a) => u.requested_name && (a.name.replace(/㈜|\(주\)|주식회사|\s/g, '').includes(u.requested_name.replace(/㈜|\(주\)|주식회사|\s/g, ''))))?.code || '';
  const pending = users.filter((u) => u.status === 'pending');
  const approved = users.filter((u) => u.status === 'approved' && u.role === 'agency');
  const rejected = users.filter((u) => u.status === 'rejected');
  const roleSel = (r) => `<select class="rl"><option value="staff" ${r !== 'owner' && r !== 'manager' ? 'selected' : ''}>직원</option><option value="owner" ${r === 'owner' ? 'selected' : ''}>대표자</option>${isSuper() ? `<option value="prospect" ${r === 'prospect' ? 'selected' : ''}>신규 대리점</option><option value="manager" ${r === 'manager' ? 'selected' : ''}>본사 담당자</option>` : ''}</select>`;
  const managers = users.filter((u) => u.role === 'manager' && u.status === 'approved');
  // 담당 대리점 수 = 담당자 매핑표에서 이름이 같은 곳(가입하면 자동 연결) · 그중 파트너센터에 등록된 곳
  const [hm, hl] = isSuper() ? await Promise.all([sb.from('hq_agency_map').select('agency_code,mgr_name,team').limit(2000), sb.from('hq_leads').select('name,team')]) : [{}, {}];
  const nsp = (x) => String(x || '').replace(/\s/g, '');
  const hqCount = (u) => {
    const reg = agencies.filter((a) => a.manager_id === u.id).length, mine = (hm.data || []).filter((x) => nsp(x.mgr_name) === nsp(u.contact_name)).length;
    const lead = (hl.data || []).find((x) => nsp(x.name) === nsp(u.contact_name)), team = lead ? (hm.data || []).filter((x) => nsp(x.team) === nsp(lead.team)).length : 0;
    return `${lead ? `${esc(lead.team)} 팀장 · 팀 전체 <b>${team}</b>곳` : `담당 대리점 <b>${Math.max(mine, reg)}</b>곳`}${mine || lead ? '' : reg ? '' : ' <small class="muted">— 담당자 매핑표에 같은 이름이 없음</small>'}${lead ? '' : `<div class="muted small">파트너센터 등록 ${reg}곳</div>`}`;
  };
  const prospects = users.filter((u) => u.role === 'prospect' && u.status === 'approved');
  const who = (u) => `<b>${esc(u.contact_name || '-')}</b> <button type="button" class="link ename" data-ename="${u.id}" title="이름·연락처 수정">수정</button><div style="color:var(--muted);font-size:12.5px">${esc(u.email)}${u.phone ? ' · ' + esc(u.phone) : ''}${u.requested_role === 'prospect' ? ` · 영업담당 <b>${esc(u.sales_rep || '미입력')}</b>` : ''}</div>`;
  main.innerHTML = `
    <div class="bar"><h2>가입 승인</h2></div>
    <div class="card"><table class="tbl"><thead><tr><th>신청자</th><th>적어낸 대리점</th><th>연결할 대리점</th><th>구분</th><th></th></tr></thead><tbody>
      ${pending.length ? pending.map((u) => `<tr data-u="${u.id}"><td>${who(u)}</td><td>${esc(u.requested_name || '')} ${u.requested_code ? `(${esc(u.requested_code)})` : ''}<div style="color:var(--muted);font-size:12px">${fmt(u.created_at)}</div></td>
        <td><select class="ag ag-search">${opts(guess(u))}</select></td><td>${roleSel(u.requested_role)}</td>
        <td style="text-align:right;white-space:nowrap"><button class="btn small primary" data-act="approve">승인</button> <button class="btn small danger" data-act="reject">거절</button></td></tr>`).join('')
        : '<tr><td colspan="5"><div class="empty">대기 중인 신청이 없습니다.</div></td></tr>'}
    </tbody></table></div>
    <h3 class="section-title">승인된 대리점 사용자 (${approved.length})</h3>
    <div class="card"><table class="tbl"><thead><tr><th>사용자</th><th>대리점</th><th>구분</th><th></th></tr></thead><tbody>
      ${approved.length ? approved.map((u) => `<tr data-u="${u.id}"><td>${who(u)}</td><td><select class="ag ag-search">${opts(u.agency_code)}</select></td><td>${roleSel(u.agency_role)}</td>
        <td style="text-align:right;white-space:nowrap"><button class="btn small" data-act="move">변경 저장</button> <button class="btn small danger" data-act="reject">이용 중지</button></td></tr>`).join('')
        : '<tr><td colspan="4"><div class="empty">아직 없습니다.</div></td></tr>'}
    </tbody></table></div>
    ${isSuper() && prospects.length ? `<h3 class="section-title">신규 대리점 (${prospects.length}) <small class="muted">— 개설 서류 작성 중, [개설 신청]에서 검토·코드 발급</small></h3>
    <div class="card"><table class="tbl"><tbody>${prospects.map((u) => `<tr><td>${who(u)}</td><td>${esc(u.requested_name || '')}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${isSuper() ? `<div class="sec-row"><h3 class="section-title">본사 담당자 (${managers.length})</h3><button type="button" class="btn small primary" id="hqInvite">＋ 본사 직원 초대</button></div>
    <div class="card"><table class="tbl"><tbody>${managers.length ? managers.map((u) => `<tr data-u="${u.id}"><td>${who(u)}</td>
      <td>${hqCount(u)}</td>
      <td style="text-align:right"><button class="btn small danger" data-act="unmgr">담당자 해제</button></td></tr>`).join('')
      : '<tr><td><div class="empty small">본사 담당자가 없습니다. [＋ 본사 직원 초대]로 초대하세요.</div></td></tr>'}</tbody></table></div>` : ''}
    ${rejected.length ? `<h3 class="section-title">거절·중지 (${rejected.length})</h3><div class="card"><table class="tbl"><tbody>
      ${rejected.map((u) => `<tr data-u="${u.id}"><td>${who(u)}</td><td>${esc(u.requested_name || '')}</td><td><select class="ag">${opts(u.agency_code || guess(u))}</select></td><td>${roleSel(u.agency_role)}</td>
        <td style="text-align:right"><button class="btn small" data-act="approve">다시 승인</button></td></tr>`).join('')}</tbody></table></div>` : ''}`;
  bindNameEdit(main, users);
  const inv = main.querySelector('#hqInvite'); if (inv) inv.onclick = inviteHq;
  main.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
    const tr = b.closest('tr'); const id = tr.dataset.u; const code = tr.querySelector('.ag')?.value;
    const act = b.dataset.act;
    let patch;
    const rl = tr.querySelector('.rl')?.value;
    if ((act === 'approve' || act === 'move') && rl === 'prospect') {
      if (!isSuper()) return;
      patch = { status: 'approved', role: 'prospect', agency_code: null, agency_role: 'staff' };
    } else if ((act === 'approve' || act === 'move') && rl === 'manager') {
      if (!isSuper()) return;
      if (!confirm('이 계정을 본사 담당자로 지정할까요?\n배정한 대리점의 게시판·자료·가입 승인을 관리할 수 있게 됩니다.')) return;
      patch = { status: 'approved', role: 'manager', agency_code: null, agency_role: 'staff' };
    } else if (act === 'unmgr') {
      if (!confirm('본사 담당자 권한을 해제할까요? 배정된 대리점은 먼저 이관해야 합니다.')) return;

      patch = { status: 'rejected', role: 'agency', agency_code: null };
    } else if (act === 'approve' || act === 'move') {
      if (!code) return toast('연결할 대리점을 선택하세요.', true);
      const nw = pickList.find((a) => a.code === code && a.fromDir);
      if (nw) { // 포털에 처음 들어오는 대리점: 전사 코드표 이름으로 대리점 등록
        const { error: ae } = await sb.from('agencies').upsert({ code: nw.code, name: nw.name }, { onConflict: 'code', ignoreDuplicates: true });
        if (ae) return fail(ae);
        agencies.push({ code: nw.code, name: nw.name });
      }
      patch = { status: 'approved', role: 'agency', agency_code: code, agency_role: rl === 'owner' ? 'owner' : 'staff' };
    } else {
      if (!confirm('이 사용자의 이용을 막을까요?')) return;
      patch = { status: 'rejected' };
    }
    const { error } = await sb.from('profiles').update(patch).eq('id', id);
    if (error) return fail(error);
    toast(patch.role === 'prospect' ? '신규 대리점으로 승인했습니다. 개설 서류를 작성할 수 있습니다.' : patch.role === 'manager' ? '본사 담당자로 지정했습니다. 담당자 매핑표에 같은 이름이 있으면 대리점이 자동으로 연결됩니다.'
      : act === 'reject' || act === 'unmgr' ? '처리했습니다.' : `${agencyName(code)} ${ROLE_LABEL[patch.agency_role]}(으)로 저장했습니다.`); render();
  });
}

// ---------------- 관리자: 대리점 관리 ----------------
// =====================================================================
//  메뉴 권한 (본사): 담당 대리점별로 대리점 쪽 메뉴를 켜고 끔
// =====================================================================
async function viewMenus(main) {
  const { data: rows, error } = await sb.from('agency_menus').select('agency_code,hidden,updated_by,updated_at');
  if (error) { main.innerHTML = `<div class="card empty">메뉴 권한 기능을 쓰려면 데이터베이스 변경(v10_agency_menus.sql)을 먼저 적용해야 합니다.</div>`; return; }
  const H = {}; (rows || []).forEach((r) => { H[r.agency_code] = { hidden: new Set(r.hidden || []), by: r.updated_by, at: r.updated_at }; });
  const list = agencies.slice().sort((a, b) => String(a.code).localeCompare(String(b.code), 'ko', { numeric: true }));
  const off = (c, k) => H[c]?.hidden.has(k);
  main.innerHTML = `<div class="bar"><h2>메뉴 권한</h2></div>
    <p class="hint">${isSuper() ? '모든 대리점' : '담당 대리점'}의 메뉴를 켜고 끕니다. 스위치를 끄면 그 대리점의 대표자·직원 화면에서 메뉴가 사라지고, 홈 화면·검색·알림에서도 빠집니다. 바꾸면 바로 저장됩니다.<br>
    <small>'대표자만' 메뉴는 원래 직원에게는 보이지 않습니다. 홈은 항상 보입니다. <b>여러 곳을 한 번에</b> 바꾸려면 왼쪽 칸을 체크하세요.</small></p>
    <input type="text" class="agc-filter mn-q" placeholder="코드 또는 대리점명으로 찾기">
    <div class="card mn-bulk" id="mnBulk" hidden>
      <div class="mn-bh"><b id="mnCnt">0곳 선택</b><button type="button" class="link" id="mnClear">선택 해제</button>
        <span class="grow"></span>
        <button type="button" class="btn small" data-preset="on">모든 메뉴 켜기</button>
        <button type="button" class="btn small" data-preset="off">모든 메뉴 끄기</button>
        <select id="mnCopy" class="mn-copy"><option value="">다른 대리점 설정 복사…</option>${list.map((a) => `<option value="${esc(a.code)}">${esc(a.code)} ${esc(a.name)}</option>`).join('')}</select></div>
      <div class="mn-bset">${MENU_DEFS.map(([k, l]) => `<div class="mn-bitem" data-bk="${k}"><span>${esc(l)}</span>
        <div class="seg"><button type="button" data-bv="" class="on">그대로</button><button type="button" data-bv="1">켜기</button><button type="button" data-bv="0">끄기</button></div></div>`).join('')}
        <button type="button" class="btn small primary" id="mnApply">선택한 곳에 적용</button></div>
    </div>
    <div class="card mn-wrap"><table class="tbl mn-tbl"><thead><tr><th class="c"><input type="checkbox" id="mnAll" title="보이는 대리점 모두 선택"></th><th class="l">대리점</th>
      ${MENU_DEFS.map(([k, l, note]) => `<th><div>${esc(l)}</div>${note ? `<small>${note}</small>` : ''}
        <div class="mn-all"><button type="button" class="link" data-all="${k}" data-v="1">켜기</button>·<button type="button" class="link" data-all="${k}" data-v="0">끄기</button></div></th>`).join('')}
      <th class="l">마지막 변경</th></tr></thead>
    <tbody>${list.map((a) => `<tr data-code="${esc(a.code)}"><td class="c"><input type="checkbox" class="mn-pick"></td><td class="l"><b>${esc(a.code)}</b> ${esc(a.name)}</td>
      ${MENU_DEFS.map(([k]) => `<td><label class="mn-sw"><input type="checkbox" data-k="${k}" ${off(a.code, k) ? '' : 'checked'}><span></span></label></td>`).join('')}
      <td class="l mn-at">${H[a.code]?.at ? `${esc(H[a.code].by || '')} · ${fmt(H[a.code].at)}` : '<span class="muted">기본(모두 보임)</span>'}</td></tr>`).join('')}</tbody></table></div>
    ${list.length ? '' : '<div class="card empty">담당 대리점이 없습니다.</div>'}`;
  const hiddenOf = (tr) => [...tr.querySelectorAll('input[data-k]')].filter((c) => !c.checked).map((c) => c.dataset.k);
  const mark = (tr, d) => { tr.querySelector('.mn-at').textContent = `${d.updated_by || ''} · ${fmt(d.updated_at)}`; tr.classList.add('mn-saved'); setTimeout(() => tr.classList.remove('mn-saved'), 900); };
  // 여러 곳을 한 번에 저장 (요청 1번)
  const saveMany = async (trs) => {
    const { data, error: e } = await sb.from('agency_menus').upsert(trs.map((tr) => ({ agency_code: tr.dataset.code, hidden: hiddenOf(tr) })), { onConflict: 'agency_code' }).select('agency_code,updated_by,updated_at');
    if (e) throw e;
    const by = Object.fromEntries((data || []).map((d) => [d.agency_code, d]));
    trs.forEach((tr) => by[tr.dataset.code] && mark(tr, by[tr.dataset.code]));
  };
  const snap = (trs) => trs.map((tr) => [tr, [...tr.querySelectorAll('input[data-k]')].map((c) => c.checked)]);
  const restore = (sn) => sn.forEach(([tr, v]) => tr.querySelectorAll('input[data-k]').forEach((c, i) => { c.checked = v[i]; }));
  main.querySelectorAll('tbody input[data-k]').forEach((c) => c.onchange = () => saveMany([c.closest('tr')]).then(() => toast(`${c.closest('tr').dataset.code} 저장됨`)).catch((e) => { c.checked = !c.checked; fail(e); }));

  // 선택
  const rowsAll = () => [...main.querySelectorAll('tbody tr')];
  const picked = () => rowsAll().filter((tr) => tr.querySelector('.mn-pick').checked);
  const bulk = main.querySelector('#mnBulk'), allBox = main.querySelector('#mnAll');
  const sync = () => {
    const n = picked().length, vis = rowsAll().filter((tr) => !tr.hidden);
    bulk.hidden = !n; main.querySelector('#mnCnt').textContent = `${n}곳 선택`;
    rowsAll().forEach((tr) => tr.classList.toggle('mn-picked', tr.querySelector('.mn-pick').checked));
    const pv = vis.filter((tr) => tr.querySelector('.mn-pick').checked).length;
    allBox.checked = vis.length > 0 && pv === vis.length; allBox.indeterminate = pv > 0 && pv < vis.length;
  };
  main.querySelectorAll('.mn-pick').forEach((c) => c.onchange = sync);
  allBox.onchange = () => { rowsAll().filter((tr) => !tr.hidden).forEach((tr) => { tr.querySelector('.mn-pick').checked = allBox.checked; }); sync(); };
  main.querySelector('#mnClear').onclick = () => { rowsAll().forEach((tr) => { tr.querySelector('.mn-pick').checked = false; }); sync(); };
  main.querySelectorAll('.mn-bitem .seg button').forEach((b) => b.onclick = () => { b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); });

  const applyTo = async (trs, fn, what) => {
    if (!trs.length) return toast('바꿀 대리점이 없습니다.');
    if (!confirm(`${trs.length}곳에 ${what}`)) return;
    const sn = snap(trs);
    trs.forEach(fn);
    try { await saveMany(trs); toast(`${trs.length}곳 저장됨`); } catch (e) { restore(sn); fail(e); }
  };
  main.querySelector('#mnApply').onclick = () => {
    const set = [...main.querySelectorAll('.mn-bitem')].map((d) => [d.dataset.bk, d.querySelector('.seg .on').dataset.bv]).filter(([, v]) => v !== '');
    if (!set.length) return toast('바꿀 메뉴를 [켜기] 또는 [끄기]로 골라 주세요.', true);
    const desc = set.map(([k, v]) => `${MENU_DEFS.find((m) => m[0] === k)[1]} ${v === '1' ? '켜기' : '끄기'}`).join(', ');
    applyTo(picked(), (tr) => set.forEach(([k, v]) => { tr.querySelector(`input[data-k="${k}"]`).checked = v === '1'; }), `적용할까요?\n${desc}`);
  };
  main.querySelectorAll('[data-preset]').forEach((b) => b.onclick = () => {
    const v = b.dataset.preset === 'on';
    applyTo(picked(), (tr) => tr.querySelectorAll('input[data-k]').forEach((c) => { c.checked = v; }), `모든 메뉴를 ${v ? '켤까요' : '끌까요'}?${v ? '' : '\n(홈만 보이게 됩니다)'}`);
  });
  main.querySelector('#mnCopy').onchange = (e) => {
    const src = rowsAll().find((tr) => tr.dataset.code === e.target.value); e.target.value = '';
    if (!src) return;
    const vals = Object.fromEntries([...src.querySelectorAll('input[data-k]')].map((c) => [c.dataset.k, c.checked]));
    const on = MENU_DEFS.filter(([k]) => vals[k]).map((m) => m[1]);
    applyTo(picked().filter((tr) => tr !== src), (tr) => tr.querySelectorAll('input[data-k]').forEach((c) => { c.checked = vals[c.dataset.k]; }),
      `${src.dataset.code} ${agencyName(src.dataset.code)} 설정을 복사할까요?\n켜짐: ${on.join(', ') || '없음'}`);
  };
  // 표 위 열 단위 켜기·끄기: 선택한 곳이 있으면 선택한 곳만, 없으면 보이는 대리점 전체
  main.querySelectorAll('[data-all]').forEach((b) => b.onclick = () => {
    const k = b.dataset.all, v = b.dataset.v === '1', sel = picked();
    const base = sel.length ? sel : rowsAll().filter((tr) => !tr.hidden);
    const trs = base.filter((tr) => tr.querySelector(`input[data-k="${k}"]`).checked !== v);
    const label = MENU_DEFS.find((m) => m[0] === k)[1];
    applyTo(trs, (tr) => { tr.querySelector(`input[data-k="${k}"]`).checked = v; }, `${sel.length ? '선택한' : '보이는'} 대리점의 '${label}' 메뉴를 ${v ? '켤까요' : '끌까요'}?`);
  });
  const q = main.querySelector('.mn-q');
  liveSearch(q, () => { const t = agNorm(q.value); rowsAll().forEach((tr) => { tr.hidden = !agMatch(tr.dataset.code, tr.cells[1].textContent.replace(/^\s*\S+\s*/, ''), t); }); sync(); });
  q.dataset.enh = '1';
}

async function viewAgencies(main) {
  const { data: users } = await sb.from('profiles').select('id,agency_code,status,role,agency_role,contact_name,email,phone,created_at').eq('status', 'approved');
  const mgrs = (users || []).filter((u) => ['manager','admin'].includes(u.role));
  const mgrSel = a => esc(mgrs.find(m => m.id === a.manager_id)?.contact_name || '총관리자 직접');
  const byAg = {}; (users || []).forEach((u) => { if (u.agency_code && u.role === 'agency') (byAg[u.agency_code] ||= []).push(u); });
  Object.values(byAg).forEach((l) => l.sort((a, b) => (a.agency_role === 'owner' ? 0 : 1) - (b.agency_role === 'owner' ? 0 : 1) || String(a.created_at).localeCompare(b.created_at)));
  const userCell = (a) => {
    const l = byAg[a.code] || [], own = l.filter((u) => u.agency_role === 'owner').length;
    if (!l.length) return '<span class="muted">0명</span>';
    return `<button type="button" class="ag-users" data-users="${esc(a.code)}" aria-expanded="${st.agOpen === a.code}">${l.length}명 <small>(대표 ${own} · 직원 ${l.length - own})</small> <span class="ag-caret">${st.agOpen === a.code ? '▴' : '▾'}</span></button>${own ? '' : '<span class="ct-st red ag-noown">대표 없음</span>'}`;
  };
  const userRows = (a) => `<tr class="ag-urow" ${st.agOpen === a.code ? '' : 'hidden'}><td></td><td colspan="4"><table class="ag-utbl"><thead><tr><th>이름</th><th>아이디 (이메일)</th><th>연락처</th><th>가입일</th><th>구분</th><th></th></tr></thead><tbody>
      ${(byAg[a.code] || []).map((u) => `<tr data-u="${u.id}"><td><b>${esc(u.contact_name || '-')}</b> <button type="button" class="link ename" data-ename="${u.id}" title="이름·연락처 수정">수정</button></td><td class="ag-mail">${esc(u.email)}</td><td>${esc(u.phone || '-')}</td><td>${fmt(u.created_at).slice(0, 10)}</td>
        <td><select class="ag-role"><option value="owner" ${u.agency_role === 'owner' ? 'selected' : ''}>대표</option><option value="staff" ${u.agency_role !== 'owner' ? 'selected' : ''}>직원</option></select></td>
        <td style="text-align:right"><button class="btn small" data-urole="${u.id}" disabled>변경</button></td></tr>`).join('')}</tbody></table>
      <p class="hint">대표는 계약·대리점 정보·직원 승인 메뉴를 쓰고, 전자계약에 날인할 수 있습니다. 직원은 공지·자료실·게시판만 씁니다.</p></td></tr>`;
  main.innerHTML = `
    <div class="bar"><h2>대리점 관리</h2><span class="hint">담당자 변경은 담당자 매핑에서 진행하세요.</span><div class="grow"></div><span style="color:var(--muted);font-size:13px">${agencies.length}곳</span></div>
    <form class="card form-card" id="af" style="max-width:none;margin-bottom:16px;display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
      <label class="field" style="margin:0;width:140px"><span>대리점 코드</span><input type="text" name="code" required></label>
      <label class="field" style="margin:0;flex:1;min-width:200px"><span>대리점명</span><input type="text" name="name" required></label>
      <button class="btn primary">추가</button></form>
    <div class="card"><table class="tbl"><thead><tr><th style="width:110px">코드</th><th>대리점명</th><th>본사 담당자</th><th>사용자</th><th></th></tr></thead><tbody>
      ${agencies.map((a) => `<tr data-c="${esc(a.code)}"><td>${esc(a.code)}</td><td><input type="text" class="nm" value="${esc(a.name)}"></td><td>${mgrSel(a)}</td><td>${userCell(a)}</td>
        <td style="text-align:right;white-space:nowrap"><button class="btn small" data-act="save">저장</button> <button class="btn small danger" data-act="del">삭제</button></td></tr>${userRows(a)}`).join('')}
    </tbody></table></div>`;
  bindNameEdit(main, users || []);
  main.querySelectorAll('[data-users]').forEach((b) => b.onclick = () => {
    const open = st.agOpen !== b.dataset.users; st.agOpen = open ? b.dataset.users : null;
    main.querySelectorAll('.ag-urow').forEach((r) => { r.hidden = true; });
    main.querySelectorAll('[data-users]').forEach((x) => { x.setAttribute('aria-expanded', 'false'); x.querySelector('.ag-caret').textContent = '▾'; });
    if (open) { b.closest('tr').nextElementSibling.hidden = false; b.setAttribute('aria-expanded', 'true'); b.querySelector('.ag-caret').textContent = '▴'; }
  });
  main.querySelectorAll('.ag-role').forEach((sel) => sel.onchange = () => {
    const btn = sel.closest('tr').querySelector('[data-urole]'); const u = (users || []).find((x) => x.id === btn.dataset.urole);
    btn.disabled = sel.value === (u.agency_role === 'owner' ? 'owner' : 'staff'); btn.classList.toggle('primary', !btn.disabled);
  });
  main.querySelectorAll('[data-urole]').forEach((b) => b.onclick = async () => {
    const u = (users || []).find((x) => x.id === b.dataset.urole), role = b.closest('tr').querySelector('.ag-role').value;
    const nm = u.contact_name || u.email, ag = agencyName(u.agency_code);
    const others = (byAg[u.agency_code] || []).filter((x) => x.id !== u.id && x.agency_role === 'owner');
    const msg = role === 'owner'
      ? `${nm}(${u.email})님을 ${ag}의 대표로 바꿀까요?\n계약·대리점 정보·직원 승인 메뉴를 쓰고 전자계약에 날인할 수 있게 됩니다.${others.length ? `\n\n※ 이미 대표 ${others.map((x) => x.contact_name || x.email).join(', ')}님이 있습니다. 대표가 여러 명이 됩니다.` : ''}`
      : `${nm}(${u.email})님을 직원으로 바꿀까요?\n계약·대리점 정보 메뉴와 전자계약 날인 권한이 사라집니다.${others.length ? '' : `\n\n※ 바꾸면 ${ag}에 대표가 없게 됩니다.`}`;
    if (!confirm(msg)) return;
    const { error } = await sb.from('profiles').update({ agency_role: role }).eq('id', u.id);
    if (error) return fail(error);
    toast(`${nm}님을 ${role === 'owner' ? '대표' : '직원'}로 바꿨습니다.`); render();
  });
  main.querySelector('#af').onsubmit = async (e) => {
    e.preventDefault(); const v = form(e.target);
    const { error } = await sb.from('agencies').insert({ code: v.code.trim(), name: v.name.trim() });
    if (error) return fail(error.code === '23505' ? new Error('이미 있는 코드입니다.') : error);
    toast('추가했습니다.'); boot();
  };
  main.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
    const tr = b.closest('tr'); const code = tr.dataset.c;
    if (b.dataset.act === 'save') {
      const { error } = await sb.from('agencies').update({ name: tr.querySelector('.nm').value.trim() }).eq('code', code);
      if (error) return fail(error); toast('저장했습니다.'); boot();
    } else {
      if (!confirm(`${code} 대리점을 삭제할까요?\n이 대리점의 게시글·자료 기록도 함께 삭제됩니다.`)) return;
      const { error } = await sb.from('agencies').delete().eq('code', code);
      if (error) return fail(error);
      if (st.agency === code) st.agency = null;
      toast('삭제했습니다.'); boot();
    }
  });
}

// =====================================================================
//  공통 도우미: 마크다운 편집기, 모달, 공통 첨부파일
// =====================================================================
const MD_TOOLS = [
  ['H', '제목', '\n## ', ''], ['B', '굵게', '**', '**'], ['•', '목록', '\n- ', ''], ['1.', '번호 목록', '\n1. ', ''],
  ['☐', '체크리스트', '\n- [ ] ', ''], ['“', '인용', '\n> ', ''], ['링크', '링크', '[', '](https://)'],
  ['▦', '표', '\n| 항목 | 내용 |\n|---|---|\n| ', ' |  |\n'], ['—', '구분선', '\n\n---\n', ''],
];
function mdEditor(name, value, rows = 14) {
  return `<div class="mded" data-md="${name}">
    <div class="mded-bar">${MD_TOOLS.map(([l, t], i) => `<button type="button" title="${t}" data-tool="${i}">${l}</button>`).join('')}
      <span class="grow"></span><button type="button" class="mded-prev">미리보기</button></div>
    <textarea name="${name}" rows="${rows}" placeholder="내용을 입력하세요. 위 버튼으로 제목·목록·표 등을 넣을 수 있습니다.">${esc(value || '')}</textarea>
    <div class="mded-view md" hidden></div></div>`;
}
function bindMdEditors(root) {
  root.querySelectorAll('.mded').forEach((ed) => {
    const ta = ed.querySelector('textarea'), view = ed.querySelector('.mded-view'), pv = ed.querySelector('.mded-prev');
    ed.querySelectorAll('[data-tool]').forEach((b) => b.onclick = () => {
      const [, , pre, post] = MD_TOOLS[b.dataset.tool];
      const s = ta.selectionStart, e = ta.selectionEnd, sel = ta.value.slice(s, e);
      ta.value = ta.value.slice(0, s) + pre + sel + post + ta.value.slice(e);
      ta.focus(); ta.selectionStart = ta.selectionEnd = s + pre.length + sel.length;
    });
    pv.onclick = () => {
      const on = view.hidden; view.hidden = !on; ta.hidden = on;
      if (on) view.innerHTML = md(ta.value) || '<p class="muted">내용 없음</p>';
      pv.textContent = on ? '편집' : '미리보기';
    };
  });
}

// 로그인 후 첫 화면에서 한 번만(브라우저 창 기준) 새 알림 요약을 띄운다. 항목을 누르면 해당 건이 펼쳐지고, 건을 누르면 바로 열림
async function briefDetails(k, ctx) {
  const last = (p) => (p.comments || []).slice().sort((a, b) => a.created_at.localeCompare(b.created_at)).pop();
  const ag = (code) => `${code} ${agencyName(code)}`;
  if (k === 'inbox') {
    const { data } = await sb.from('posts').select('id,title,agency_code,last_activity,comments(author_role,created_at)').eq('kind', 'question').in('question_state',Q_ACTIVE).order('last_activity', { ascending: false }).limit(200);
    return (data || [])
      .map((p) => ({ t: p.title, sub: `${ag(p.agency_code)} · ${last(p) ? '추가 문의' : '새 문의'} · ${fmt(p.last_activity)}`, nav: { tab: 'inbox', postId: p.id } }));
  }
  if (k === 'board') {
    const { data } = await sb.from('posts').select('id,title,last_activity,comments(author_role,created_at,body)').eq('agency_code', me.agency_code).eq('kind', 'question').order('last_activity', { ascending: false }).limit(100);
    const ans = (data || []).filter((p) => ['admin','manager'].includes(last(p)?.author_role));
    const { mine } = await readMap(ans.map((p) => p.id));
    return ans.filter((p) => !mine[p.id] || new Date(mine[p.id]) < new Date(last(p).created_at))
      .map((p) => ({ t: p.title, sub: `답변: ${String(last(p).body || '').replace(/\s+/g, ' ').slice(0, 40)} · ${fmt(last(p).created_at)}`, nav: { tab: 'board', postId: p.id } }));
  }
  if (k === 'contracts') {
    const { data } = await sb.from('contracts').select('id,title,kind,agency_code,signed_at,sent_at').eq('status', isAdmin() ? 'agency_signed' : 'sent').order('updated_at', { ascending: false }).limit(20);
    return (data || []).map((c) => ({ t: `${c.title} (${c.kind})`, sub: isAdmin() ? `${ctNo(c.id)} · ${ag(c.agency_code)} · 대리점 날인 ${fmt(c.signed_at)}` : `${ctNo(c.id)} · 본사 요청 ${fmt(c.sent_at)}`, nav: { tab: 'contracts', ctId: c.id } }));
  }
  if (k === 'users') {
    const { data } = await sb.from('profiles').select('contact_name,email,requested_name,requested_code,requested_role,created_at').eq('status', 'pending').order('created_at', { ascending: false }).limit(20);
    return (data || []).map((u) => ({ t: `${u.contact_name || u.email}${u.requested_name ? ` · ${u.requested_name}` : ''}${u.requested_code ? `(${u.requested_code})` : ''}`,
      sub: `${u.requested_role === 'prospect' ? '신규 대리점' : u.requested_role === 'owner' ? '대표자' : '직원'} 가입 신청 · ${fmt(u.created_at)}`, nav: { tab: 'users' } }));
  }
  if (k === 'onboarding') {
    const { data } = await sb.from('onboard_apps').select('id,company_name,ceo_name,submitted_at').eq('status', 'submitted').order('submitted_at', { ascending: false }).limit(20);
    return (data || []).map((a) => ({ t: a.company_name || '(상호 미입력)', sub: `대표 ${a.ceo_name || '-'} · 제출 ${fmt(a.submitted_at)}`, nav: { tab: 'onboarding', obId: a.id } }));
  }
  if (k === 'notices') {
    const { data } = await sb.from('notices').select('id,title,created_at').gt('created_at', ctx.seenNotice).order('created_at', { ascending: false }).limit(20);
    return (data || []).map((n) => ({ t: n.title, sub: fmt(n.created_at), nav: { tab: 'notices', noticeId: n.id } }));
  }
  if (k === 'settle') {
    const { data } = await sb.from('agency_docs').select('id,title,period,kind').is('first_viewed_at', null).order('created_at', { ascending: false }).limit(20);
    return (data || []).map((d) => ({ t: d.title, sub: `${d.period} · ${d.kind}`, nav: { tab: 'settle' } }));
  }
  if (k === 'library') {
    const { data } = await sb.from('lib_pages').select('id,title,icon,summary,created_at').gt('created_at', ctx.seenLib).order('created_at', { ascending: false }).limit(20);
    return (data || []).map((p) => ({ t: p.title, icon: p.icon, sum: p.summary, at: p.created_at, sub: `새 자료 · ${fmt(p.created_at)}`, nav: { tab: 'library', libPage: p.id } }));
  }
  if (k === 'myagency') {
    const { data } = await sb.rpc('my_members');
    return (data || []).filter((m) => m.status === 'pending').map((m) => ({ t: m.contact_name || m.email || '직원', sub: `직원 가입 신청${m.created_at ? ' · ' + fmt(m.created_at) : ''}`, nav: { tab: 'myagency' } }));
  }
  return [];
}
function showLoginBrief(items, go, ctx = {}) {
  const key = `portal_brief_${me.id}`, hideKey = `portal_brief_hide_${me.id}`;
  if (safeLS.get(hideKey) === todayKey()) return;
  try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, '1'); } catch { return; }
  const all = items.filter(([, , n]) => n > 0);
  if (!all.length) return;
  const libN = (all.find(([k]) => k === 'library') || [])[2] || 0;
  const list = all.filter(([k]) => k !== 'library');
  const wrap = document.createElement('div'); wrap.className = 'modal-bg';
  wrap.innerHTML = `<div class="modal card brief" role="dialog" aria-modal="true"><h3>새 알림 ${all.reduce((a, [, , n]) => a + n, 0)}건</h3>
    <p class="hint">${esc(me.contact_name || '')}님, 확인이 필요한 항목입니다. 항목을 누르면 내용을 볼 수 있습니다.</p>
    ${libN ? `<section class="brief-lib"><div class="brief-lib-h"><span>새로 올라온 자료 <b>${libN}</b></span><button type="button" class="link" data-liball>자료실 가기 ›</button></div>
      <div class="brief-lib-row" id="briefLib"><div class="brief-load">불러오는 중…</div></div></section>` : ''}
    ${list.length ? `<ul class="brief-list">${list.map(([k, l, n]) => `<li data-k="${k}"><button type="button" class="brief-row" aria-expanded="false"><span class="brief-car">▸</span><span>${esc(l)}</span><b>${n}건</b></button>
      <div class="brief-det" hidden></div></li>`).join('')}</ul>` : ''}
    <div class="modal-btns brief-btns"><button type="button" class="btn ghost" data-today>오늘 하루 보지 않기</button><button type="button" class="btn primary" data-x>확인</button></div>
    ${ctx.onConfirm ? '<p class="brief-foot">확인을 누르면 공지·자료는 읽은 것으로 처리됩니다. 문의 답변·전자계약·정산 자료는 처리할 때까지 알려 드립니다.</p>' : ''}</div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  const open = (nav) => { close(); resetView(); Object.assign(st, { q: '', filter: 'all' }, nav); window.scrollTo(0, 0); render(); };
  wrap.querySelector('[data-x]').onclick = () => { ctx.onConfirm?.(); close(); };
  wrap.querySelector('[data-today]').onclick = () => { safeLS.set(hideKey, todayKey()); close(); };
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  if (libN) {
    wrap.querySelector('[data-liball]').onclick = () => { close(); go('library'); };
    briefDetails('library', ctx).then((rows) => {
      const box = wrap.querySelector('#briefLib'); if (!box) return;
      box.innerHTML = rows.length ? rows.slice(0, 8).map((r, j) => `<button type="button" class="brief-lc" data-j="${j}">
        <span class="brief-lc-top"><em>NEW</em></span>
        <b>${esc(r.t)}</b>${r.sum ? `<small>${esc(String(r.sum).replace(/\s+/g, ' ').slice(0, 70))}</small>` : ''}
        <i>${esc(ago(r.at))}</i></button>`).join('') : '<div class="brief-load">표시할 자료가 없습니다.</div>';
      box.querySelectorAll('.brief-lc').forEach((b) => b.onclick = () => open(rows[+b.dataset.j].nav));
    }).catch(() => { const box = wrap.querySelector('#briefLib'); if (box) box.innerHTML = '<div class="brief-load">자료를 불러오지 못했습니다.</div>'; });
  }
  wrap.querySelectorAll('.brief-list > li').forEach((li) => {
    const btn = li.querySelector('.brief-row'), det = li.querySelector('.brief-det'), k = li.dataset.k;
    let loaded = false;
    btn.onclick = async () => {
      const on = det.hidden; det.hidden = !on; btn.setAttribute('aria-expanded', String(on)); li.classList.toggle('open', on);
      if (!on || loaded) return;
      det.innerHTML = '<div class="brief-load">불러오는 중…</div>';
      try {
        const rows = await briefDetails(k, ctx); loaded = true;
        const shown = rows.slice(0, 5);
        det.innerHTML = (shown.length ? shown.map((r, j) => `<button type="button" class="brief-item" data-j="${j}"><b>${esc(r.t)}</b><small>${esc(r.sub)}</small></button>`).join('')
          : '<div class="brief-load">표시할 내용이 없습니다.</div>')
          + `<button type="button" class="brief-all">${rows.length > 5 ? `외 ${rows.length - 5}건 · ` : ''}전체 보기 ›</button>`;
        det.querySelectorAll('.brief-item').forEach((b) => b.onclick = () => open(shown[+b.dataset.j].nav));
        det.querySelector('.brief-all').onclick = () => { close(); go(k); };
      } catch (e) { det.innerHTML = '<div class="brief-load">내용을 불러오지 못했습니다.</div>'; }
    };
  });
  setTimeout(() => wrap.querySelector('[data-x]')?.focus(), 0);
}

// 본사: 사용자 이름·연락처 고치기 (가입 승인·대리점 관리)
function bindNameEdit(root, users) {
  root.querySelectorAll('[data-ename]').forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    const u = users.find((x) => x.id === b.dataset.ename); if (!u) return;
    modal('이름·연락처 수정', `<p class="hint">${esc(u.email)}</p>
      <label class="field"><span>이름 <small>(대표자·직원 본인 실명)</small></span><input type="text" name="name" required maxlength="30" autocomplete="off" value="${esc(u.contact_name || '')}"></label>
      <label class="field"><span>연락처</span><input type="tel" name="phone" maxlength="20" value="${esc(u.phone || '')}"></label>
      ${u.role === 'prospect' ? '담당자는 총관리자의 담당자 매핑에서 변경합니다.' : ''}`, async (v) => {
      const { error } = await sb.from('profiles').update({ contact_name: v.name.trim(), phone: v.phone.trim() }).eq('id', u.id);
      if (error) throw error; toast('저장했습니다.'); render();
    });
  });
}

function modal(title, bodyHtml, onSubmit, submitLabel = '저장', wide = false) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-bg';
  wrap.innerHTML = `<form class="modal card ${wide ? 'wide' : ''}"><h3>${esc(title)}</h3>${bodyHtml}
    <div class="modal-btns"><button type="button" class="btn" data-x>취소</button><button class="btn primary">${esc(submitLabel)}</button></div></form>`;
  document.body.appendChild(wrap);
  const f = wrap.querySelector('form');
  const close = () => wrap.remove();
  wrap.querySelector('[data-x]').onclick = close;
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector('.btn.primary'); btn.disabled = true;
    try { await onSubmit(form(f), f); close(); } catch (err) { fail(err); btn.disabled = false; }
  };
  setTimeout(() => f.querySelector('input,select,textarea')?.focus(), 0);
  return wrap;
}

async function uploadCommon(file, ref) {
  const ext = (file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
  const path = `common/${crypto.randomUUID()}${ext}`;
  const { error: upErr } = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream' });
  if (upErr) throw upErr;
  const { error } = await sb.from('common_files').insert({ ...ref, file_name: file.name, storage_path: path, size: file.size });
  if (error) throw error;
}
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i, PDF_EXT = /\.pdf$/i, XLS_EXT = /\.(xlsx|xlsm|xls|csv)$/i;
const canPreview = (n) => IMG_EXT.test(n) || PDF_EXT.test(n) || XLS_EXT.test(n);
const fileIcon = (n) => { const e = (String(n).match(/\.([a-z0-9]{2,4})$/i) || [, ''])[1].toUpperCase(); return e ? `<span class="fext">${e === 'JPEG' ? 'JPG' : e}</span>` : ''; };
const pvBtn = (f) => canPreview(f.file_name) ? `<button type="button" class="btn small" data-pv="${esc(f.storage_path)}" data-name="${esc(f.file_name)}">미리보기</button>` : '';
function commonFilesHtml(files, editable = false) {
  if (!files?.length) return '';
  const pv = files.filter((f) => canPreview(f.file_name));
  return `${pv.length && !editable ? `<div class="thumbs">${pv.map((f) => `<button type="button" class="thumb" data-pv="${esc(f.storage_path)}" data-name="${esc(f.file_name)}" title="${esc(f.file_name)} 미리보기">
      <div class="thumb-box" data-thumb="${esc(f.storage_path)}" data-kind="${IMG_EXT.test(f.file_name) ? 'img' : PDF_EXT.test(f.file_name) ? 'pdf' : 'xls'}" data-name="${esc(f.file_name)}"><span class="thumb-wait">${fileIcon(f.file_name)}</span></div>
      <div class="thumb-cap">${fileIcon(f.file_name)} ${esc(f.file_name)}</div></button>`).join('')}</div>` : ''}
    <div class="files">${files.map((f) => `<div class="f"><span>${fileIcon(f.file_name)}</span><span class="n">${esc(f.file_name)}</span><span class="s">${fmtSize(f.size)}</span>
    ${editable ? `<button type="button" class="btn small danger" data-rmfile="${f.id}" data-path="${esc(f.storage_path)}">삭제</button>`
               : `${pvBtn(f)}<button type="button" class="btn small" data-dl="${esc(f.storage_path)}" data-name="${esc(f.file_name)}">다운로드</button>`}</div>`).join('')}</div>`;
}

// ---------- 미리보기 (이미지 · PDF · 엑셀) ----------
const urlCache = new Map();
async function signedUrl(path) {
  const c = urlCache.get(path); if (c && c.exp > Date.now()) return c.url;
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 3600); if (error) throw error;
  urlCache.set(path, { url: data.signedUrl, exp: Date.now() + 3500e3 }); return data.signedUrl;
}
const wbCache = new Map();   // 같은 엑셀을 썸네일·미리보기에서 두 번 받지 않도록
function workbookOf(path, name) {
  if (!wbCache.has(path)) wbCache.set(path, signedUrl(path).then((u) => fetch(u)).then((r) => r.arrayBuffer()).then((b) => renderWorkbook(b, name)));
  return wbCache.get(path);
}
async function hydrateThumbs(root) {
  const boxes = [...root.querySelectorAll('[data-thumb]')]; if (!boxes.length) return;
  const imgs = boxes.filter((b) => b.dataset.kind === 'img');
  if (imgs.length) {
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(imgs.map((i) => i.dataset.thumb), 3600);
    (data || []).forEach((d, k) => { if (!d.signedUrl) return; urlCache.set(imgs[k].dataset.thumb, { url: d.signedUrl, exp: Date.now() + 3500e3 });
      imgs[k].innerHTML = `<img src="${esc(d.signedUrl)}" alt="">`; });
  }
  for (const b of boxes.filter((x) => x.dataset.kind !== 'img')) {
    try {
      if (b.dataset.kind === 'pdf') {
        const cv = document.createElement('canvas'); await renderPdfThumb(await signedUrl(b.dataset.thumb), cv, 320);
        b.innerHTML = ''; b.appendChild(cv);
      } else {
        const sheets = await workbookOf(b.dataset.thumb, b.dataset.name);
        b.innerHTML = `<div class="thumb-sheet">${sheets[0]?.html || ''}</div>`;
        const inner = b.firstElementChild, t = inner.querySelector('table');
        if (t) { const sc = Math.min(1, b.clientWidth / t.offsetWidth); inner.style.transform = `scale(${sc})`; }
      }
    } catch (e) { console.warn('썸네일 실패', e); }
  }
}
async function openPreview(path, name, page = 0) {
  const box = document.createElement('div');
  box.className = 'lightbox';
  box.innerHTML = `<div class="lb-top"><span class="lb-name">${esc(name)}</span><span class="grow"></span>
    <span class="lb-zoom" hidden><button type="button" class="btn small" data-z="-">−</button><span class="lb-zv">100%</span><button type="button" class="btn small" data-z="+">+</button>
      <button type="button" class="btn small" data-z="fit">화면 맞춤</button></span>
    <button type="button" class="btn small" data-lbdl>다운로드</button><button type="button" class="btn small" data-lbx>닫기 ✕</button></div>
    <div class="lb-body"><div class="empty" style="color:#cbd2dc">불러오는 중…</div></div>`;
  document.body.appendChild(box); document.body.style.overflow = 'hidden';
  const close = () => { box.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  box.querySelector('[data-lbx]').onclick = close;
  box.onclick = (e) => { if (e.target === box || e.target.classList.contains('lb-body')) close(); };
  box.querySelector('[data-lbdl]').onclick = async () => {
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 120, { download: name });
    if (error) return fail(error); window.location.href = data.signedUrl;
  };
  const body = box.querySelector('.lb-body');
  try {
    const url = await signedUrl(path);
    if (IMG_EXT.test(name)) {
      body.innerHTML = `<img class="lb-img" src="${esc(url)}" alt="${esc(name)}">`;
    } else if (PDF_EXT.test(name)) {
      const purl = page > 1 ? `${url}#page=${page}` : url;
      body.innerHTML = `<iframe class="lb-pdf" src="${esc(purl)}" title="${esc(name)}"></iframe>
        <a class="lb-open" href="${esc(purl)}" target="_blank" rel="noopener">화면에 안 보이면 새 창에서 열기 </a>`;
    } else if (XLS_EXT.test(name)) {
      const sheets = await workbookOf(path, name);
      const zoomUi = box.querySelector('.lb-zoom'); zoomUi.hidden = false;
      let zoom = 1, cur = 0;
      const apply = () => { const p = body.querySelector('.xv-page'); if (p) p.style.zoom = zoom; box.querySelector('.lb-zv').textContent = Math.round(zoom * 100) + '%'; };
      const fit = () => { const t = body.querySelector('.xv-page table'); if (!t) return; zoom = Math.min(1.2, (body.clientWidth - 40) / t.offsetWidth); apply(); };
      const show = (i) => {
        cur = i; const sh = sheets[i];
        body.innerHTML = `${sheets.length > 1 ? `<div class="lb-sheets">${sheets.map((x, k) => `<button type="button" class="chip ${k === i ? 'on' : ''}" data-sheet="${k}">${esc(x.name)}</button>`).join('')}</div>` : ''}
          ${sh.truncated ? '<p class="lb-note">앞 500행만 표시합니다. 전체는 다운로드해서 확인하세요.</p>' : ''}
          <div class="xv-page">${DOMPurify.sanitize(sh.html, { ADD_ATTR: ['target'] })}</div>`;
        body.querySelectorAll('[data-sheet]').forEach((b) => b.onclick = () => show(Number(b.dataset.sheet)));
        requestAnimationFrame(fit);
      };
      box.querySelectorAll('[data-z]').forEach((b) => b.onclick = () => {
        if (b.dataset.z === 'fit') return fit();
        zoom = Math.max(.3, Math.min(3, zoom + (b.dataset.z === '+' ? .1 : -.1))); apply();
      });
      show(0);
    }
  } catch (e) { console.error(e); body.innerHTML = `<div class="empty" style="color:#fff">미리보기를 열 수 없습니다. 다운로드해서 확인해 주세요.</div>`; }
}

function bindRemoveFiles(root) {
  root.querySelectorAll('[data-rmfile]').forEach((b) => b.onclick = async () => {
    if (!confirm('이 첨부파일을 삭제할까요?')) return;
    await sb.storage.from(BUCKET).remove([b.dataset.path]);
    const { error } = await sb.from('common_files').delete().eq('id', b.dataset.rmfile);
    if (error) return fail(error);
    b.closest('.f').remove(); toast('첨부파일을 삭제했습니다.');
  });
}
// 같은 이름의 파일을 다시 올리면 옛 파일은 지우고 새 파일로 교체 (옛 양식이 남지 않게)
async function removeSameName(existing, newFiles) {
  const names = new Set(newFiles.map((f) => f.name.normalize('NFC')));
  const old = (existing || []).filter((f) => names.has(f.file_name.normalize('NFC')));
  if (!old.length) return;
  await sb.storage.from(BUCKET).remove(old.map((f) => f.storage_path));
  const { error } = await sb.from('common_files').delete().in('id', old.map((f) => f.id)); if (error) throw error;
}
async function deleteCommonFiles(col, id) {
  const { data } = await sb.from('common_files').select('storage_path').eq(col, id);
  if (data?.length) await sb.storage.from(BUCKET).remove(data.map((f) => f.storage_path));
}

// =====================================================================
//  공지사항 (모든 대리점 공통)
// =====================================================================
async function viewNotices(main) {
  if (st.noticeEdit) return viewNoticeEdit(main);
  if (st.noticeId) return viewNotice(main);
  let q = sb.from('notices').select('id,title,body,pinned,pin_until,author_name,created_at,common_files(count)')
    .order('created_at', { ascending: false }).limit(300);
  if (st.q) { const k = pgq(st.q); q = q.or(`title.ilike.%${k}%,body.ilike.%${k}%`); }
  const { data: list, error } = await q; if (error) throw error;
  sortNotices(list);
  main.innerHTML = `<div class="bar"><h2>공지사항</h2>${searchBox('공지 검색')}<div class="grow"></div>
    ${isSuper() ? '<button class="btn primary" id="newN">공지 작성</button>' : ''}</div>
    <div class="card list">${list.length ? list.map((n) => `<div class="item notice-row ${pinActive(n) ? 'pinned' : ''}" data-n="${n.id}">
      <span class="badge ${pinActive(n) ? 'notice' : 'gray'}">${pinActive(n) ? '중요' + pinLabel(n) : '공지'}</span>
      <div><div class="t">${esc(n.title)}${isNew(n.created_at) ? ' <span class="new">N</span>' : ''}</div>
        ${plain(n.body, 80) ? `<div class="snip">${esc(plain(n.body, 80))}</div>` : ''}
        <div class="meta"><span>${esc(n.author_name || '')}</span>${n.common_files?.[0]?.count ? `<span>첨부 ${n.common_files[0].count}</span>` : ''}</div></div>
      <div class="right">${fmt(n.created_at).slice(0, 10)}</div></div>`).join('')
      : `<div class="empty">${st.q ? '검색 결과가 없습니다.' : '등록된 공지가 없습니다.'}</div>`}</div>`;
  bindSearchBox(main);
  main.querySelectorAll('[data-n]').forEach((el) => el.onclick = () => { st.noticeId = Number(el.dataset.n); render(); });
  const nb = main.querySelector('#newN'); if (nb) nb.onclick = () => { st.noticeEdit = 'new'; render(); };
}

async function viewNotice(main) {
  const [{ data: n, error }, { data: files }] = await Promise.all([
    sb.from('notices').select('*').eq('id', st.noticeId).maybeSingle(),
    sb.from('common_files').select('*').eq('notice_id', st.noticeId).order('id'),
    Promise.resolve(markSeen(['n:' + st.noticeId])),
  ]);
  if (error) throw error;
  if (!n) { st.noticeId = null; main.innerHTML = '<div class="empty">공지를 찾을 수 없습니다.</div>'; return; }
  main.innerHTML = `<div class="bar"><button class="btn" id="back">← 목록</button><div class="grow"></div>
    ${isSuper() ? '<button class="btn small" id="edit">수정</button> <button class="btn small danger" id="del">삭제</button>' : ''}</div>
    <article class="card post">
      <span class="badge ${pinActive(n) ? 'notice' : 'gray'}">${pinActive(n) ? '중요 공지' + pinLabel(n) : '공지'}</span>
      <h3>${esc(n.title)}</h3>
      <div class="meta">${esc(n.author_name || '')} · ${fmt(n.created_at)}${n.updated_at && new Date(n.updated_at) - new Date(n.created_at) > 60000 ? ` (수정 ${fmt(n.updated_at)})` : ''}</div>
      <div class="md body-md">${md(n.body)}</div>
      ${commonFilesHtml(files)}
    </article>
    ${isAdmin() ? '<section class="card rd-box" id="rdBox"><div class="rd-head">대리점 읽음 현황 <span class="muted small">불러오는 중…</span></div></section>' : ''}`;
  main.querySelector('#back').onclick = () => { st.noticeId = null; render(); };
  if (!isAdmin()) sb.from('notice_reads').insert({ notice_id: n.id }).then(() => {});
  else noticeReadBox(main.querySelector('#rdBox'), n.id);
  bindDownloads(main);
  if (isSuper()) {
    main.querySelector('#edit').onclick = () => { st.noticeEdit = n.id; render(); };
    main.querySelector('#del').onclick = async () => {
      if (!confirm('이 공지와 첨부파일을 삭제할까요?')) return;
      await deleteCommonFiles('notice_id', n.id);
      const { error: e } = await sb.from('notices').delete().eq('id', n.id); if (e) return fail(e);
      st.noticeId = null; toast('삭제했습니다.'); render();
    };
  }
}

async function viewNoticeEdit(main) {
  const isNewN = st.noticeEdit === 'new';
  let n = { title: '', body: '', pinned: false, pin_until: null }, files = [];
  if (!isNewN) {
    const r = await sb.from('notices').select('*').eq('id', st.noticeEdit).single(); if (r.error) throw r.error; n = r.data;
    files = (await sb.from('common_files').select('*').eq('notice_id', n.id).order('id')).data || [];
  }
  main.innerHTML = `<div class="bar"><button class="btn" id="back">← 취소</button><h2>${isNewN ? '공지 작성' : '공지 수정'}</h2></div>
    <form class="card form-card wide" id="nf">
      <label class="field"><span>제목</span><input type="text" name="title" required maxlength="200" value="${esc(n.title)}"></label>
      <div class="pin-row"><label class="check"><input type="checkbox" name="pinned" ${n.pinned ? 'checked' : ''}> 중요 공지 (홈 배너·목록 맨 위)</label>
        <label class="check">고정 기한 <input type="date" name="pin_until" value="${esc(n.pin_until || '')}"> <small class="muted">비우면 계속 고정</small></label></div>
      <div class="field"><span>내용</span>${mdEditor('body', n.body)}</div>
      ${files.length ? `<div class="field"><span>기존 첨부파일</span>${commonFilesHtml(files, true)}</div>` : ''}
      <label class="field"><span>첨부파일 추가 <small>(여러 개 가능, 파일당 50MB 이하 · 같은 이름이면 새 파일로 교체)</small></span><input type="file" name="files" multiple></label>
      <p class="hint">모든 승인된 대리점에 공개됩니다.</p>
      <button class="btn primary" id="sub">${isNewN ? '등록' : '저장'}</button><span class="progress" id="prog"></span>
    </form>`;
  bindMdEditors(main); bindRemoveFiles(main);
  main.querySelector('#back').onclick = () => { st.noticeEdit = null; render(); };
  main.querySelector('#nf').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target; const btn = main.querySelector('#sub'); btn.disabled = true;
    const newFiles = [...f.files.files];
    if (newFiles.some((x) => x.size > 50 * 1024 * 1024)) { btn.disabled = false; return toast('50MB를 넘는 파일이 있습니다.', true); }
    try {
      const row = { title: f.title.value.trim(), body: f.body.value, pinned: f.pinned.checked, pin_until: f.pinned.checked && f.pin_until.value ? f.pin_until.value : null };
      let id = n.id;
      if (isNewN) {
        row.author_name = me.contact_name || me.email;
        const r = await sb.from('notices').insert(row).select('id').single(); if (r.error) throw r.error; id = r.data.id;
      } else {
        const r = await sb.from('notices').update(row).eq('id', id); if (r.error) throw r.error;
      }
      await removeSameName(files, newFiles);
      for (let i = 0; i < newFiles.length; i++) {
        main.querySelector('#prog').textContent = `파일 ${i + 1}/${newFiles.length} 올리는 중…`;
        await uploadCommon(newFiles[i], { notice_id: id });
      }
      toast(isNewN ? '공지를 등록했습니다.' : '저장했습니다.');
      st.noticeEdit = null; st.noticeId = id; render();
    } catch (err) { fail(err); btn.disabled = false; }
  };
}

// =====================================================================
//  공통 자료실 (노션형: 분류 > 하위분류 > 페이지)
// =====================================================================
const libOpen = new Set();
async function loadLib() {
  const [{ data: cats, error: e1 }, { data: pages, error: e2 }, { data: files }] = await Promise.all([
    sb.from('lib_categories').select('*').order('sort').order('id'),
    sb.from('lib_pages').select('id,category_id,title,icon,sort,updated_at,created_at,author_name,featured,summary,body').order('sort').order('id'),
    sb.from('common_files').select('id,page_id,file_name,storage_path').not('page_id', 'is', null).order('id'),
  ]);
  if (e1) throw e1; if (e2) throw e2;
  const fileNames = new Map(), pageFiles = new Map();
  (files || []).forEach((f) => {
    if (!fileNames.has(f.page_id)) { fileNames.set(f.page_id, []); pageFiles.set(f.page_id, []); }
    fileNames.get(f.page_id).push(f.file_name); pageFiles.get(f.page_id).push(f);
  });
  return { cats, pages, fileNames, pageFiles };
}
const catChildren = (cats, pid) => cats.filter((c) => (c.parent_id ?? null) === (pid ?? null));
function catPath(cats, id) {
  const out = []; let c = cats.find((x) => x.id === id);
  while (c) { out.unshift(c); c = c.parent_id ? cats.find((x) => x.id === c.parent_id) : null; }
  return out;
}
const topNo = (cats, id) => { const root = catPath(cats, id)[0]; return root ? catChildren(cats, null).indexOf(root) + 1 : 0; };
const numBadge = (n, big = false) => n ? `<span class="tnum c${(n - 1) % 6}${big ? ' big' : ''}">${n}</span>` : '';
function catPageCount(cats, pages, id) {
  return pages.filter((p) => p.category_id === id).length + catChildren(cats, id).reduce((s, c) => s + catPageCount(cats, pages, c.id), 0);
}

// ---------- 자료실 검색 (띄어쓰기 무시 · 같은 뜻 묶음 · 첨부 PDF/이미지 내용까지) ----------
// 같은 뜻으로 쓰이는 말 묶음 (검색어가 묶음에 들어 있으면 묶음 전체로 찾음)
const LIB_SYN = [
  ['이지오더', 'easyorder', '이지오더플러스', '테이블오더', '전자메뉴판', '태블릿오더'],
  ['이지포스에어', 'easyposair', '에어', 'air'],
  ['플레이스플러스', 'placeplus', 'place+', '플레이스+', '플플'],
  ['커넥트', 'npayconnect', 'connect', '네이버커넥트', '엔페이커넥트', 'npay'],
  ['이지qr', 'easyqr', '네이버qr', '큐알', 'qr'],
  ['이지포스', 'easypos', '포스', 'pos'],
  ['이지톡페이', 'easytalkpay', '톡페이', '알림톡결제', '청구서결제', '비대면결제', '앱카드결제'],
  ['키오스크', 'kiosk', '무인'], ['주방프린터', '주방', '프린터', 'kds'], ['무선', '와이파이', 'wifi'],
  ['복수사업자', '다중사업자', '두사업자', '사업자여러'],
  ['빵스캐너', '빵', '베이커리', '상품인식', 'imu', '아임유', '스캐너'],
  ['매뉴얼', '가이드', '설명서', '사용법', '설정방법'], ['설치', '세팅', '셋팅', '초기설정'],
  ['프로모션', '이벤트', '인센티브', '지원금', '정책', '할인'], ['양식', '서식', '신청서', '의뢰서'], ['이관', '코드이관'],
  ['asp', '관리자웹', 'smarteasypos'], ['연동', '연결'],
];
const LIB_SYN_ALL = new Set(LIB_SYN.flat());
function libTerms(q) {
  const ws = cleanQ(q).split(/\s+/).filter(Boolean), joined = isNorm(ws.join(''));
  // '이지 오더', '주방 프린터'처럼 띄어 쓴 한 낱말은 하나로
  return (ws.length > 1 && LIB_SYN_ALL.has(joined) ? [joined] : ws).map((w) => {
    const n = isNorm(w);
    // 묶음 낱말과 충분히 겹칠 때만 같은 뜻으로 봄 ('서브포스'가 '포스' 묶음으로 퍼지지 않게)
    const hitLen = (g) => Math.max(0, ...g.filter((x) => n.includes(x) || (x.length > 1 && n.length > 1 && x.includes(n))).map((x) => Math.min(x.length, n.length)));
    const need = Math.max(2, Math.ceil(n.length * 0.6));
    const grp = LIB_SYN.map((g) => [g, hitLen(g)]).filter(([, l]) => l >= need || (l > 0 && l === n.length)).sort((a, b) => b[1] - a[1])[0]?.[0];
    return { w: n, syn: grp ? grp.filter((x) => x !== n) : [] };
  }).filter((t) => t.w);
}
// 첨부파일 내용 색인 (GitHub Actions가 만든 common/lib-index.json — 3시간마다·업로드 후 갱신)
let libIdx = null, libIdxAt = 0;
async function loadLibIndex() {
  if (libIdx && Date.now() - libIdxAt < 10 * 60 * 1000) return libIdx;
  try {
    const { data: su, error } = await sb.storage.from(BUCKET).createSignedUrl('common/lib-index.json', 60);
    if (error) throw error;
    const r = await fetch(`${su.signedUrl}&t=${Date.now()}`, { cache: 'no-store' });
    const j = r.ok ? await r.json() : { files: [] };
    j.files.forEach((f) => { f.norm = f.pages.map((t) => isNorm(t)); });
    libIdx = j; libIdxAt = Date.now();
  } catch { libIdx = { files: [] }; }
  return libIdx;
}
// 원문에서 찾은 말 주변 글 (띄어쓰기가 달라도 찾음)
function libSnippet(text, words) {
  for (const w of words) {
    const re = new RegExp([...w].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s·.,/()\\-_]*'), 'i');
    const m = re.exec(text); if (!m) continue;
    const s = Math.max(0, m.index - 40), e = Math.min(text.length, m.index + m[0].length + 60);
    const one = (t) => esc(t.replace(/\s+/g, ' '));
    return `${s > 0 ? '…' : ''}${one(text.slice(s, m.index))}<mark>${one(m[0])}</mark>${one(text.slice(m.index + m[0].length, e))}${e < text.length ? '…' : ''}`;
  }
  return '';
}
// 페이지마다 점수: 제목 > 요약 > 본문·첨부파일명 > 첨부 내용. 검색어가 모두 맞는 것 우선
function libFind(lib, idx, q) {
  const terms = libTerms(q); if (!terms.length) return { terms, rows: [] };
  const byPage = new Map(); (idx?.files || []).forEach((f) => { if (!byPage.has(f.page_id)) byPage.set(f.page_id, []); byPage.get(f.page_id).push(f); });
  const rows = [];
  for (const p of lib.pages) {
    const T = isNorm(p.title), S = isNorm(p.summary), B = isNorm(p.body), F = isNorm((lib.fileNames?.get(p.id) || []).join(' '));
    const docs = byPage.get(p.id) || [];
    let tot = 0, hit = 0; const docHits = [];
    for (const t of terms) {
      const vars = [t.w, ...t.syn.filter((x) => x.length >= 2)], longVars = [t.w, ...t.syn.filter((x) => x.length >= 3)];
      const has = (s) => vars.some((v) => s.includes(v));
      let sc = T.includes(t.w) ? 10 : S.includes(t.w) ? 8 : (B.includes(t.w) || F.includes(t.w)) ? 6 : has(T + S) ? 5 : has(B + F) ? 4 : 0;
      const num = /^\d+$/.test(t.w) ? new RegExp(`(?<!\\d)${t.w}(?!\\d)`) : null;   // 숫자는 띄어쓰기 무시하면 엉뚱한 숫자와 붙으므로 원문에서 찾음
      for (const d of docs) d.norm.forEach((n, i) => { if (num ? num.test(d.pages[i]) : (longVars.some((v) => n.includes(v)) || (t.w.length >= 2 && n.includes(t.w)))) docHits.push({ d, i, t }); });
      if (!sc && docHits.some((h) => h.t === t)) sc = 3;
      if (!sc && t.w.length >= 3) { const bg = bigrams(t.w), have = bigrams(T + S); let m = 0; bg.forEach((b) => { if (have.has(b)) m++; }); if (bg.size && m / bg.size >= 0.67) sc = 2; }
      if (sc) hit++; tot += sc;
    }
    if (!hit) continue;
    // 첨부 내용에서 찾은 쪽 (검색어가 많이 맞는 쪽 먼저, 최대 3개)
    const pageKey = new Map();
    docHits.forEach((h) => { const k = `${h.d.path}#${h.i}`; const o = pageKey.get(k) || { d: h.d, i: h.i, ts: new Set() }; o.ts.add(h.t); pageKey.set(k, o); });
    const spots = [...pageKey.values()].sort((a, b) => b.ts.size - a.ts.size || a.i - b.i).slice(0, 3).map((o) => {
      const words = [...o.ts].flatMap((t) => [t.w, ...t.syn.filter((x) => x.length >= 3)]);
      return { path: o.d.path, name: o.d.name, page: o.i + 1, multi: o.d.pages.length > 1, snip: libSnippet(o.d.pages[o.i], words) };
    });
    rows.push({ p, s: tot * (hit / terms.length), full: hit === terms.length, spots, more: Math.max(0, pageKey.size - 3) });
  }
  rows.sort((a, b) => (b.full - a.full) || (b.s - a.s));
  const full = rows.filter((r) => r.full);
  return { terms, rows: full.length ? full : rows, partial: !full.length && rows.length > 0 };
}

// ---------- 제품별 모아 보기 (제목·요약의 낱말로 자동 분류) ----------
const LIB_PRODUCTS = [
  { k: 'connect', n: '네이버 커넥트', i: 'N', kw: ['커넥트', 'npayconnect', 'connect'] },
  { k: 'qr', n: '이지QR', i: '', kw: ['이지qr', '네이버qr', 'easyqr'] },
  { k: 'place', n: '플레이스 플러스', i: '', kw: ['플레이스플러스', '플레이스+', 'place+'] },
  { k: 'order', n: '이지오더+', i: '', kw: ['이지오더', 'easyorder', '테이블오더'] },
  { k: 'pos', n: '이지포스', i: '', kw: ['이지포스', 'easypos', 'asp'], not: ['air', '에어'] },
  { k: 'air', n: '이지포스 에어', i: '', kw: ['이지포스에어', 'easyposair', '에어'] },
  { k: 'talkpay', n: '이지톡페이', i: '', kw: ['이지톡페이', 'easytalkpay', '톡페이'] },
];
const libProdOf = (p) => { const s = isNorm(`${p.title} ${p.summary}`); return LIB_PRODUCTS.filter((x) => x.kw.some((k) => s.includes(k)) && !(x.not || []).some((k) => s.includes(k))).map((x) => x.k); };
function libProdChips(lib, cur) {
  const chips = LIB_PRODUCTS.map((x) => ({ x, n: lib.pages.filter((p) => libProdOf(p).includes(x.k)).length })).filter((c) => c.n);
  return chips.length ? `<div class="lib-prods">${chips.map(({ x, n }) => `<button type="button" class="chip prod ${cur === x.k ? 'on' : ''}" data-prod="${x.k}">${x.i === 'N' ? '<span class="nv-dot sm">N</span>' : x.i} ${esc(x.n)} <small>${n}</small></button>`).join('')}</div>` : '';
}
function bindProdChips(el) {
  el.querySelectorAll('[data-prod]').forEach((b) => b.onclick = () => { Object.assign(st, { libProd: st.libProd === b.dataset.prod ? null : b.dataset.prod, libCat: null, libPage: null, libQ: '' }); render(); });
}
function libProdView(el, lib) {
  const x = LIB_PRODUCTS.find((v) => v.k === st.libProd);
  if (!x) { st.libProd = null; return libHomeView(el, lib); }
  const pages = lib.pages.filter((p) => libProdOf(p).includes(x.k));
  const groups = catChildren(lib.cats, null).map((c) => {
    const ids = new Set([c.id]); const add = (id) => catChildren(lib.cats, id).forEach((k) => { ids.add(k.id); add(k.id); }); add(c.id);
    return { c, ps: pages.filter((p) => ids.has(p.category_id)).sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0)) };
  }).filter((g) => g.ps.length);
  el.innerHTML = `<div class="crumbs"><a href="#" data-crumb="">자료실</a> › <span>제품별</span></div>
    <div class="lib-head"><h2>${x.i === 'N' ? '<span class="nv-dot">N</span>' : x.i} ${esc(x.n)} 자료 모아 보기</h2><p class="muted">매뉴얼·소개·프로모션을 한 화면에 모았습니다.</p></div>
    ${libProdChips(lib, x.k)}
    ${x.k === 'connect' ? '<div class="nv-banner" id="nvGo"><span class="nv-logo">N</span><div><b>네이버 커넥트 기능·업데이트</b><span>커넥트 기능 검색과 버전별 업데이트 내역</span></div><em>바로 가기 ›</em></div>' : ''}
    ${groups.map((g) => `<h3 class="section-title">${esc(g.c.name)} <span class="muted">${g.ps.length}</span></h3>${pageRows(g.ps, lib)}`).join('') || '<div class="card empty">자료가 없습니다.</div>'}`;
  bindCrumbs(el); bindPageRows(el, lib); bindProdChips(el);
  const nv = el.querySelector('#nvGo'); if (nv) nv.onclick = () => { Object.assign(st, { libCat: 'naver', libProd: null }); render(); };
}

async function viewLibrary(main) {
  const lib = await loadLib();
  if (st.libEdit) return viewLibEdit(main, lib);
  // 현재 위치의 상위 분류 펼치기
  const cur = st.libPage ? lib.pages.find((p) => p.id === st.libPage)?.category_id : (st.libCat === 'naver' ? null : st.libCat);
  catPath(lib.cats, cur).forEach((c) => libOpen.add(c.id));

  main.innerHTML = `<div class="lib">
    <aside class="lib-side card ${st.libPage || st.libCat || st.libQ || st.libProd ? 'collapsed' : ''}" id="lside">
      <button type="button" class="lib-toggle" id="ltog">분류 보기</button>
      <form class="lib-search" id="ls"><input type="search" name="q" placeholder="자료실 검색 (첨부 내용까지)" value="${esc(st.libQ)}"></form>
      <div class="lib-home ${!st.libCat && !st.libPage && !st.libQ && !st.libProd ? 'on' : ''}" id="lhome">자료실 홈</div>
      <div class="lib-home nv ${st.libCat === 'naver' ? 'on' : ''}" id="lnaver"><span class="nv-dot">N</span>네이버 커넥트 기능·업데이트</div>
      <nav class="lib-tree">${treeHtml(lib, null, 0)}</nav>
      ${isSuper() ? '<button class="btn small block-sm" id="addCat">+ 분류 추가</button>' : ''}
    </aside>
    <section class="lib-main" id="lmain"></section></div>`;
  const lmain = main.querySelector('#lmain');
  main.querySelector('#ltog').onclick = () => main.querySelector('#lside').classList.toggle('collapsed');

  main.querySelector('#ls').onsubmit = (e) => { e.preventDefault(); st.libQ = cleanQ(e.target.q.value); st.libPage = null; st.libCat = null; st.libProd = null; render(); };
  main.querySelector('#lhome').onclick = () => { Object.assign(st, { libCat: null, libPage: null, libQ: '', libProd: null }); render(); };
  main.querySelector('#lnaver').onclick = () => { Object.assign(st, { libCat: 'naver', libPage: null, libQ: '', libProd: null }); render(); };
  main.querySelectorAll('[data-tcat]').forEach((el) => el.onclick = (e) => {
    const id = Number(el.dataset.tcat);
    if (e.target.closest('.tw')) { libOpen.has(id) ? libOpen.delete(id) : libOpen.add(id); return render(); }
    libOpen.add(id); Object.assign(st, { libCat: id, libPage: null, libQ: '', libProd: null }); render();
  });
  main.querySelectorAll('[data-tpage]').forEach((el) => el.onclick = () => { Object.assign(st, { libPage: Number(el.dataset.tpage), libQ: '', libProd: null }); render(); });
  const ac = main.querySelector('#addCat'); if (ac) ac.onclick = () => catDialog(null, null);

  if (st.libCat === 'naver') return naverView(lmain);
  if (st.libQ) return libSearchView(lmain, lib);
  if (st.libPage) return libPageView(lmain, lib);
  if (st.libCat) return libCatView(lmain, lib);
  if (st.libProd) return libProdView(lmain, lib);
  return libHomeView(lmain, lib);
}

function treeHtml(lib, pid, depth) {
  return catChildren(lib.cats, pid).map((c) => {
    const open = libOpen.has(c.id);
    const kids = catChildren(lib.cats, c.id), hasKids = kids.length > 0;   // 자료 목록은 오른쪽에만 (왼쪽은 분류·개수만)
    const lead = depth === 0 ? numBadge(topNo(lib.cats, c.id)) : '';
    return `<div class="tnode d${Math.min(depth, 2)}">
      <div class="trow cat d${Math.min(depth, 2)} ${st.libCat === c.id && !st.libPage ? 'on' : ''}" data-tcat="${c.id}">
        ${lead}<span class="tn">${esc(c.name)}</span>
        <span class="tc">${catPageCount(lib.cats, lib.pages, c.id) || ''}</span><span class="tw">${hasKids ? (open ? '▾' : '▸') : ''}</span></div>
      ${open && hasKids ? `<div class="tkids">${treeHtml(lib, c.id, depth + 1)}</div>` : ''}
    </div>`;
  }).join('');
}

// NEW: 7일 안에 등록 · UP: 7일 안에 내용 수정(분류 이동은 수정 아님 — v29)
const libBadge = (p) => p.created_at && daysAgo(p.created_at) < 7 ? ' <span class="new">NEW</span>'
  : p.updated_at && daysAgo(p.updated_at) < 7 && (new Date(p.updated_at) - new Date(p.created_at)) > 864e5 ? ' <span class="new upd">UP</span>' : '';
function pageCards(pages, cats) {
  return `<div class="pcards">${pages.map((p) => `<div class="pcard" data-goto-page="${p.id}">
    <div class="pc-t">${p.featured ? '<span class="star">★</span>' : ''}${esc(p.title)}${libBadge(p)}</div>
    <div class="pc-m">${cats ? esc(catPath(cats, p.category_id).map((c) => c.name).join(' › ')) : esc(libSummary(p))}</div></div>`).join('')}</div>`;
}

// ---------- 자료 목록 (넓은 카드: 표지 · 요약 · 종류/파일 정보 · 바로 보기/받기) ----------
const LIB_KINDS = [
  ['manual', '매뉴얼', ['매뉴얼', '가이드', '설명서', '사용법', '설치', '설정', '교육', '방법', 'otp']],
  ['promo', '프로모션', ['프로모션', '이벤트', '인센티브', '지원금', '할인', '혜택']],
  ['form', '양식', ['양식', '서식', '신청서', '의뢰서', '동의서', '계약서']],
  ['policy', '정책', ['정책', '수수료', '규정', '기준']],
  ['intro', '소개', ['소개', '제안서', '브로슈어', '리플렛', '카탈로그', '안내']],
];
function libKindOf(p) {
  for (const src of [p.title, p.summary]) {
    const t = isNorm(src || '');
    const k = LIB_KINDS.find(([, , kw]) => kw.some((w) => t.includes(w)));
    if (k) return k;
  }
  return ['etc', '기타', []];
}
const libSummary = (p) => (p.summary || String(p.body || '').split('\n').map((l) => l.replace(/^[#>*\-\s_]+|[*_`]/g, '').trim()).find((l) => l.length > 4) || '').slice(0, 120);
const extOf = (n) => (/\.([a-z0-9]+)$/i.exec(n || '')?.[1] || '').toUpperCase();
let libThumbUrl = new Map(), libThumbAt = 0;
async function libSign(paths) {
  if (Date.now() - libThumbAt > 50 * 60 * 1000) { libThumbUrl = new Map(); libThumbAt = Date.now(); }
  const need = [...new Set(paths)].filter((x) => x && !libThumbUrl.has(x));
  if (need.length) {
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(need, 3600);
    (data || []).forEach((d) => libThumbUrl.set(d.path, d.signedUrl || ''));
  }
}
function pageRows(pages, lib, cats) {
  return `<div class="prows">${pages.map((p) => {
    const fs = lib.pageFiles?.get(p.id) || [], [kk, kn] = libKindOf(p), sum = libSummary(p);
    const exts = [...new Set(fs.map((f) => extOf(f.file_name)).filter(Boolean))];
    const one = fs.length === 1 ? fs[0] : null;
    return `<div class="prow" data-goto-page="${p.id}">
      <div class="pr-thumb" data-thumb="${p.id}"><span class="pr-ph"><small>${esc(exts[0] || '글')}</small></span></div>
      <div class="pr-body">
        <div class="pr-t">${p.featured ? '<span class="star">★</span>' : ''}${esc(p.title)}${libBadge(p)}</div>
        ${sum ? `<div class="pr-s">${esc(sum)}</div>` : ''}
        <div class="pr-chips"><span class="kchip k-${kk}">${kn}</span>
          ${exts.map((e) => `<span class="fchip">${esc(e)}</span>`).join('')}
          ${fs.length > 1 ? `<span class="fchip">파일 ${fs.length}개</span>` : ''}<span class="fchip pages" data-pages="${p.id}" hidden></span>
          ${cats ? `<span class="pr-path">${esc(catPath(cats, p.category_id).map((c) => c.name).join(' › '))}</span>` : ''}</div>
      </div>
      <div class="pr-act">${one ? `<button type="button" class="btn small primary" data-pv="${p.id}">바로 보기</button><button type="button" class="btn small" data-pdl="${p.id}">받기</button>`
        : `<button type="button" class="btn small ${fs.length ? 'primary' : ''}">${fs.length ? `자료 ${fs.length}개 보기` : '내용 보기'} ›</button>`}</div>
    </div>`;
  }).join('')}</div>`;
}
function bindPageRows(root, lib) {
  bindPageCards(root);
  const fileOf = (id) => (lib.pageFiles?.get(Number(id)) || [])[0];
  const seen = (id) => { if (!isAdmin()) sb.from('lib_views').insert({ page_id: Number(id) }).then(() => {}); };
  root.querySelectorAll('[data-pv]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); const f = fileOf(b.dataset.pv); if (!f) return; seen(b.dataset.pv); openPreview(f.storage_path, f.file_name); });
  root.querySelectorAll('[data-pdl]').forEach((b) => b.onclick = async (e) => {
    e.stopPropagation(); const f = fileOf(b.dataset.pdl); if (!f) return; seen(b.dataset.pdl);
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(f.storage_path, 120, { download: f.file_name });
    if (error) return fail(error); window.location.href = data.signedUrl;
  });
  // 표지·쪽수 (색인에 있는 것만 — 없으면 아이콘 그대로)
  loadLibIndex().then(async (idx) => {
    const byPath = new Map((idx?.files || []).map((f) => [f.path, f]));
    const boxes = [...root.querySelectorAll('[data-thumb]')];
    const want = boxes.map((b) => ({ b, fs: (lib.pageFiles?.get(Number(b.dataset.thumb)) || []).map((f) => byPath.get(f.storage_path)).filter(Boolean) }));
    want.forEach(({ b, fs }) => {
      const n = fs.reduce((s, f) => s + (f.n || 0), 0), el = root.querySelector(`[data-pages="${b.dataset.thumb}"]`);
      if (el && n > 1) { el.textContent = `${n}쪽`; el.hidden = false; }
    });
    await libSign(want.map(({ fs }) => fs.find((f) => f.thumb)?.thumb));
    want.forEach(({ b, fs }) => {
      const u = libThumbUrl.get(fs.find((f) => f.thumb)?.thumb);
      if (u) { const img = new Image(); img.alt = ''; img.decoding = 'async'; img.onload = () => { b.innerHTML = ''; b.appendChild(img); b.classList.add('has'); }; img.src = u; }
    });
  }).catch(() => {});
}
function libKindChips(pages) {
  const cnt = new Map(); pages.forEach((p) => { const [k, n] = libKindOf(p); cnt.set(k, { n, c: (cnt.get(k)?.c || 0) + 1 }); });
  if (cnt.size < 2) return '';
  const order = [...LIB_KINDS.map(([k]) => k), 'etc'].filter((k) => cnt.has(k));
  return `<div class="lib-kinds"><button type="button" class="chip ${!st.libKind ? 'on' : ''}" data-kind="">전체 <small>${pages.length}</small></button>${order.map((k) => `<button type="button" class="chip ${st.libKind === k ? 'on' : ''}" data-kind="${k}">${cnt.get(k).n} <small>${cnt.get(k).c}</small></button>`).join('')}</div>`;
}
function bindPageCards(root) {
  root.querySelectorAll('[data-goto-page]').forEach((el) => el.onclick = () => { Object.assign(st, { libPage: Number(el.dataset.gotoPage), libQ: '', libProd: null }); render(); });
}

function libHomeView(el, lib) {
  const tops = catChildren(lib.cats, null);
  const recent = [...lib.pages].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 8);
  const feat = lib.pages.filter((p) => p.featured);
  el.innerHTML = `<div class="lib-head"><h2>자료실</h2><p class="muted">제품을 고르거나, 분류를 선택하거나, 검색해서 자료를 찾으세요. 검색은 첨부 PDF 안의 내용까지 찾습니다.</p></div>
    <form class="lib-bigsearch" id="lbs"><input type="search" name="q" placeholder="예) 이지오더 주방프린터, 플레이스플러스 해제, 복수사업자" autocomplete="off"><button class="btn primary">검색</button></form>
    ${libProdChips(lib, null)}
    <div class="nv-banner" id="nvGo"><span class="nv-logo">N</span><div><b>네이버 커넥트 기능·업데이트</b><span>커넥트에 어떤 기능이 있는지 검색하고, 버전별 업데이트를 확인하세요 · 네이버 안내가 바뀌면 자동 반영</span></div><em>바로 가기 ›</em></div>
    ${feat.length ? `<h3 class="section-title">추천 자료</h3>${pageCards(feat, lib.cats)}<div style="height:18px"></div>` : ''}
    <div class="ccards">${tops.map((c, i) => `<div class="ccard" data-goto-cat="${c.id}"><div class="cc-i">${numBadge(i + 1, true)}</div>
      <div class="cc-t">${esc(c.name)}</div><div class="cc-m">자료 ${catPageCount(lib.cats, lib.pages, c.id)}개</div></div>`).join('')
      || '<div class="empty">아직 분류가 없습니다.</div>'}</div>
    ${recent.length ? `<h3 class="section-title">최근 업데이트</h3>${pageCards(recent, lib.cats)}` : ''}`;
  el.querySelectorAll('[data-goto-cat]').forEach((c) => c.onclick = () => { st.libCat = Number(c.dataset.gotoCat); render(); });
  el.querySelector('#nvGo').onclick = () => { st.libCat = 'naver'; render(); };
  el.querySelector('#lbs').onsubmit = (e) => { e.preventDefault(); const q = cleanQ(e.target.q.value); if (!q) return; Object.assign(st, { libQ: q, libCat: null, libPage: null, libProd: null }); render(); };
  bindPageCards(el); bindProdChips(el);
  if (isAdmin()) sb.rpc('lib_view_stats', { days: 30 }).then(({ data, error }) => {
    if (error || !data?.length) return;
    const top = data.sort((a, b) => b.agencies - a.agencies || b.views - a.views).slice(0, 5)
      .map((r) => ({ r, p: lib.pages.find((x) => x.id === r.page_id) })).filter((x) => x.p);
    if (!top.length) return;
    const sec = document.createElement('div');
    sec.innerHTML = `<h3 class="section-title">최근 30일 많이 본 자료 <small class="muted">(본사만 보임)</small></h3>
      <div class="card pv-top">${top.map(({ r, p }, i) => `<div class="pv-row" data-goto-page="${p.id}"><b>${i + 1}</b><span>${esc(p.title)}</span><em>${r.agencies}개 대리점 · ${r.views}회</em></div>`).join('')}</div>`;
    el.appendChild(sec); bindPageCards(sec);
  });
}

function crumbs(lib, catId, extra) {
  const path = catPath(lib.cats, catId);
  return `<div class="crumbs"><a href="#" data-crumb="">자료실</a>${path.map((c) => ` › <a href="#" data-crumb="${c.id}">${esc(c.name)}</a>`).join('')}${extra ? ` › <span>${extra}</span>` : ''}</div>`;
}
function bindCrumbs(el) {
  el.querySelectorAll('[data-crumb]').forEach((a) => a.onclick = (e) => {
    e.preventDefault(); Object.assign(st, { libCat: a.dataset.crumb ? Number(a.dataset.crumb) : null, libPage: null, libProd: null }); render();
  });
}

function libCatView(el, lib) {
  const c = lib.cats.find((x) => x.id === st.libCat);
  if (!c) { st.libCat = null; return libHomeView(el, lib); }
  if (st.libKindCat !== c.id) { st.libKind = null; st.libKindCat = c.id; }
  const kids = catChildren(lib.cats, c.id);
  const ord = (a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || (a.sort || 0) - (b.sort || 0) || String(b.updated_at).localeCompare(String(a.updated_at));
  const under = (id) => { const ids = new Set([id]); const add = (x) => catChildren(lib.cats, x).forEach((k) => { ids.add(k.id); add(k.id); }); add(id); return lib.pages.filter((p) => ids.has(p.category_id)); };
  const allPages = under(c.id), keep = (p) => !st.libKind || libKindOf(p)[0] === st.libKind;
  const pages = lib.pages.filter((p) => p.category_id === c.id && keep(p)).sort(ord);
  const groups = kids.map((k) => ({ k, ps: under(k.id).filter(keep).sort(ord) })).filter((g) => g.ps.length);
  el.innerHTML = `${crumbs(lib, c.parent_id)}
    <div class="lib-head"><h2>${c.parent_id ? '' : numBadge(topNo(lib.cats, c.id), true)} ${esc(c.name)}</h2>
      ${isSuper() ? `<div class="lib-actions"><button class="btn small primary" id="addPage">+ 페이지</button>
        ${!c.parent_id ? '<button class="btn small" id="addSub">+ 하위 분류</button>' : ''}
        <button class="btn small" id="editCat">분류 편집</button><button class="btn small danger" id="delCat">분류 삭제</button></div>` : ''}</div>
    ${libKindChips(allPages)}
    ${pages.length ? pageRows(pages, lib) : ''}
    ${groups.map((g) => `<h3 class="section-title lib-sub" data-goto-cat="${g.k.id}">${esc(g.k.name)} <span class="muted">${g.ps.length}</span> <small class="muted">›</small></h3>${pageRows(g.ps, lib)}`).join('')}
    ${!pages.length && !groups.length ? `<div class="card empty">${allPages.length ? '이 종류의 자료가 없습니다.' : '이 분류에 아직 자료가 없습니다.'}</div>` : ''}`;
  bindCrumbs(el); bindPageRows(el, lib);
  el.querySelectorAll('[data-kind]').forEach((b) => b.onclick = () => { st.libKind = b.dataset.kind || null; render(); });
  el.querySelectorAll('[data-goto-cat]').forEach((k) => k.onclick = () => { st.libCat = Number(k.dataset.gotoCat); render(); });
  if (isSuper()) {
    el.querySelector('#addPage').onclick = () => { st.libEdit = { page: 'new', cat: c.id }; render(); };
    const as = el.querySelector('#addSub'); if (as) as.onclick = () => catDialog(null, c.id);
    el.querySelector('#editCat').onclick = () => catDialog(c, c.parent_id, lib);
    el.querySelector('#delCat').onclick = async () => {
      const n = catPageCount(lib.cats, lib.pages, c.id);
      if (!confirm(`'${c.name}' 분류를 삭제할까요?${n ? `\n안에 있는 자료 ${n}개와 하위 분류도 함께 삭제됩니다.` : ''}`)) return;
      const ids = [c.id, ...catChildren(lib.cats, c.id).map((k) => k.id)];
      const pids = lib.pages.filter((p) => ids.includes(p.category_id)).map((p) => p.id);
      if (pids.length) {
        const { data: fs } = await sb.from('common_files').select('storage_path').in('page_id', pids);
        if (fs?.length) await sb.storage.from(BUCKET).remove(fs.map((f) => f.storage_path));
      }
      const { error } = await sb.from('lib_categories').delete().eq('id', c.id); if (error) return fail(error);
      st.libCat = c.parent_id || null; toast('분류를 삭제했습니다.'); render();
    };
  }
}

function catDialog(cat, parentId, lib) {
  const isEdit = !!cat;
  const parentOpts = lib && isEdit && !catChildren(lib.cats, cat.id).length
    ? `<label class="field"><span>상위 분류</span><select name="parent"><option value="">(최상위)</option>${catChildren(lib.cats, null).filter((c) => c.id !== cat.id)
        .map((c) => `<option value="${c.id}" ${c.id === cat.parent_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : '';
  modal(isEdit ? '분류 편집' : (parentId ? '하위 분류 추가' : '분류 추가'), `
    <div class="row-icon"><label class="field"><span>아이콘</span><input type="text" name="icon" maxlength="4" value="${esc(cat?.icon || '')}"></label>
    <label class="field"><span>분류 이름</span><input type="text" name="name" required maxlength="60" value="${esc(cat?.name || '')}"></label></div>
    <label class="field"><span>순서 <small>(작을수록 위)</small></span><input type="text" name="sort" inputmode="numeric" value="${cat?.sort ?? ''}"></label>
    ${parentOpts}`, async (v) => {
    const row = { name: v.name.trim(), icon: v.icon.trim() || '', sort: parseInt(v.sort, 10) || 0 };
    if (parentOpts) row.parent_id = v.parent ? Number(v.parent) : null;
    if (!isEdit) row.parent_id = parentId;
    const r = isEdit ? await sb.from('lib_categories').update(row).eq('id', cat.id)
                     : await sb.from('lib_categories').insert(row).select('id').single();
    if (r.error) throw r.error;
    if (!isEdit) { st.libCat = r.data.id; if (parentId) libOpen.add(parentId); }
    toast('저장했습니다.'); render();
  });
}

async function libPageView(el, lib) {
  const [{ data: p, error }, { data: files }] = await Promise.all([
    sb.from('lib_pages').select('*').eq('id', st.libPage).maybeSingle(),
    sb.from('common_files').select('*').eq('page_id', st.libPage).order('id'),
  ]);
  if (error) throw error;
  if (!p) { st.libPage = null; return libHomeView(el, lib); }
  markSeen([`p:${p.id}:${String(p.updated_at).slice(0, 10)}`]);
  if (!isAdmin()) sb.from('lib_views').insert({ page_id: p.id }).then(() => {});
  else sb.rpc('lib_view_stats', { days: 90 }).then(({ data }) => {
    const r = (data || []).find((x) => x.page_id === p.id), box = el.querySelector('#pvStat');
    if (box) box.innerHTML = ` · <b class="pv-stat">최근 90일 ${r ? `${r.agencies}개 대리점 · ${r.views}회 열람` : '열람 없음'}</b>`;
  });
  el.innerHTML = `${crumbs(lib, p.category_id, esc(p.title))}
    <article class="card lib-page">
      <div class="page-head"><div></div>
        ${isSuper() ? '<div class="lib-actions"><button class="btn small" id="editP">편집</button><button class="btn small danger" id="delP">삭제</button></div>' : ''}</div>
      <h1 class="page-title">${esc(p.title)}</h1>
      <div class="meta">${esc(p.author_name || '')} · 최종 수정 ${fmt(p.updated_at)}<span id="pvStat"></span></div>
      ${p.body ? `<div class="md body-md">${md(p.body)}</div>` : ''}
      ${files?.length ? `<h4 class="att-title">첨부파일 ${files.length}</h4>${commonFilesHtml(files)}` : ''}
    </article>`;
  bindCrumbs(el); bindDownloads(el);
  if (isSuper()) {
    el.querySelector('#editP').onclick = () => { st.libEdit = { page: p.id, cat: p.category_id }; render(); };
    el.querySelector('#delP').onclick = async () => {
      if (!confirm('이 페이지와 첨부파일을 삭제할까요?')) return;
      await deleteCommonFiles('page_id', p.id);
      const { error: e } = await sb.from('lib_pages').delete().eq('id', p.id); if (e) return fail(e);
      st.libPage = null; st.libCat = p.category_id; toast('삭제했습니다.'); render();
    };
  }
}

// =====================================================================
//  자료실 > 네이버 커넥트 기능·업데이트 (파일이 아닌 검색형 게시판)
//  · 기능 찾기 / 업데이트 내역 / 공지·정책 · 네이버 노션 가이드 변경 시 자동 추가(v14·v15)
// =====================================================================
const NV_CATS = ['결제', '플레이스·리뷰', 'POS 연동', '설정·관리'];
const NV_TABS = [['feature', '기능 찾기'], ['update', '업데이트 내역'], ['notice', '공지·정책']];
const NV_SYN = [['쿠폰', '할인', '멤버십', '증정'], ['리뷰', '후기', '키워드'], ['키오스크', '무인', '셀프'], ['외국인', '위챗', '알리', '해외', '중국'],
  ['지역화폐', '상품권', '서울페이', '대구로페이', '지역'], ['포스', 'pos', '연동', '이지포스', '오케이포스', '페이앤포스'], ['nfc', '삼성페이', '애플페이', '터치'],
  ['얼굴', '페이스사인'], ['업데이트', '버전', '재시작'], ['인터넷', '와이파이', '네트워크', '랜'], ['멈춤', '먹통', '재부팅', '안켜'], ['비밀번호', '1784', '설정']];
let nvCache = null;
const nvStatusCls = (s) => /준비/.test(s) ? 'todo' : /종료|불가/.test(s) ? 'no' : /사용|배포/.test(s) ? 'ok' : '';
const nvNew = (r) => (r.released && daysAgo(r.released) < 30) || (r.auto && r.created_at && daysAgo(r.created_at) < 14);
function nvScore(r, terms) {
  const T = isNorm(r.title), K = isNorm(`${r.tags} ${r.cat} ${r.version}`), B = isNorm(r.body);
  let tot = 0, hit = 0;
  for (const t of terms) {
    let sc = T.includes(t.w) ? 10 : K.includes(t.w) ? 8 : B.includes(t.w) ? 5 : t.syn.some((x) => (T + K).includes(x)) ? 3 : 0;
    if (!sc && t.w.length >= 3) { const bg = bigrams(t.w), have = bigrams(T + K + B); let m = 0; bg.forEach((b) => { if (have.has(b)) m++; }); if (m / bg.size >= 0.67) sc = 2; }
    if (sc) hit++; tot += sc;
  }
  return hit ? { s: tot * (hit / terms.length), full: hit === terms.length } : { s: 0, full: false };
}
async function naverView(el) {
  if (!nvCache) {
    const { data, error } = await sb.from('naver_features').select('*').order('released', { ascending: false, nullsFirst: false }).order('id');
    if (error) { el.innerHTML = '<div class="card empty">이 기능을 쓰려면 데이터베이스 변경(v15)이 필요합니다.</div>'; return; }
    nvCache = data;
  }
  const all = nvCache, tab = st.nvTab || 'feature', q = st.nvQ || '';
  const terms = q ? cleanQ(q).split(/\s+/).filter(Boolean).map((w) => { const n = isNorm(w); const g = NV_SYN.find((g) => g.some((x) => n.includes(x) || (n.length > 1 && x.includes(n)))); return { w: n, syn: g ? g.filter((x) => x !== n) : [] }; }) : [];
  const words = terms.flatMap((t) => [t.w, ...t.syn]).filter((w) => w.length > 1);
  const mark = (t) => { const e = esc(t); if (!words.length) return e; const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi'); return e.replace(re, '<mark>$1</mark>'); };
  const latest = all.filter((r) => r.kind === 'update').sort((a, b) => String(b.released).localeCompare(String(a.released)))[0];
  const ver = (r) => r.version ? `<span class="nv-ver">v${esc(r.version)}${r.kind === 'feature' ? '~' : ''}</span>` : '';
  const stat = (r) => r.status ? `<span class="nv-st ${nvStatusCls(r.status)}">${esc(r.status)}</span>` : '';
  const link = (r) => r.url ? `<a class="nv-link" href="${esc(r.url)}" target="_blank" rel="noopener">네이버 안내 </a>` : '';
  const adm = (r) => isSuper() ? `<span class="nv-adm"><button type="button" class="link" data-nvedit="${r.id}">편집</button><button type="button" class="link danger" data-nvdel="${r.id}">삭제</button></span>` : '';
  const card = (r) => `<article class="nv-card ${st.nvOpen === r.id ? 'open' : ''}" data-nv="${r.id}">
      <div class="nv-ch"><span class="nv-cat">${esc(r.kind === 'feature' ? r.cat : r.kind === 'update' ? '업데이트' : '공지·정책')}</span>${ver(r)}${stat(r)}${nvNew(r) ? '<span class="nv-new">NEW</span>' : ''}</div>
      <h4>${mark(r.title)}</h4>
      <div class="nv-body md">${md(r.body)}</div>
      <div class="nv-cf">${r.released ? `<span>${esc(String(r.released).replace(/-/g, '.'))}</span>` : ''}${link(r)}${adm(r)}</div>
    </article>`;
  let content;
  if (q) {
    const res = all.map((r) => ({ r, ...nvScore(r, terms) })).filter((x) => x.s > 0);
    const anyFull = res.some((x) => x.full);
    const pool = anyFull ? res.filter((x) => x.full) : res;
    const top = Math.max(0, ...pool.map((x) => x.s));
    const list = pool.filter((x) => x.s >= top * 0.45).sort((a, b) => b.s - a.s).map((x) => x.r);
    content = `<p class="nv-count">"<b>${esc(q)}</b>" 검색 결과 <b>${list.length}</b>건 <button type="button" class="link" id="nvClr">지우기</button></p>
      ${list.length && !anyFull ? '<div class="nv-partial">검색어를 모두 포함하는 기능은 없어요. 일부만 관련된 항목입니다 — 아직 지원하지 않는 기능일 수 있어요.</div>' : ''}
      ${list.length ? `<div class="nv-grid">${list.map(card).join('')}</div>` : `<div class="nv-empty"><b>커넥트 안내에서 찾지 못했어요.</b><br>아직 없는 기능이거나 다른 이름일 수 있어요. 다른 말로 검색하거나 본사 담당자에게 문의해 주세요.</div>`}`;
  } else if (tab === 'feature') {
    const cat = st.nvCat || '전체';
    const fs = all.filter((r) => r.kind === 'feature' && (cat === '전체' || r.cat === cat));
    content = `<div class="nv-chips">${['전체', ...NV_CATS].map((c) => `<button type="button" class="${cat === c ? 'on' : ''}" data-nvc="${c}">${c} <em>${all.filter((r) => r.kind === 'feature' && (c === '전체' || r.cat === c)).length}</em></button>`).join('')}</div>
      ${(cat === '전체' ? NV_CATS : [cat]).map((c) => { const g = fs.filter((r) => r.cat === c); return g.length ? `<h3 class="nv-h">${esc(c)}</h3><div class="nv-grid">${g.map(card).join('')}</div>` : ''; }).join('')}`;
  } else if (tab === 'update') {
    const us = all.filter((r) => r.kind === 'update').sort((a, b) => String(b.released).localeCompare(String(a.released)));
    content = `<div class="nv-tl">${us.map((r, i) => `<div class="nv-tli ${i === 0 ? 'latest' : ''}">
        <div class="nv-tlv"><b>v${esc(r.version)}</b><span>${esc(String(r.released || '').replace(/-/g, '.'))}</span>${i === 0 ? '<em>최신</em>' : ''}</div>
        <div class="nv-tlb md">${md(r.body)}<div class="nv-cf">${link(r)}${adm(r)}</div></div></div>`).join('')}</div>`;
  } else {
    const ns = all.filter((r) => r.kind === 'notice');
    content = ns.length ? `<div class="nv-grid">${ns.map(card).join('')}</div>` : '<div class="nv-empty">공지가 없습니다.</div>';
  }
  el.innerHTML = `<div class="crumbs"><a href="#" data-crumb="">자료실</a> › <span>네이버 커넥트 기능·업데이트</span></div>
    <section class="nv-hero">
      <div class="nv-hl"><span class="nv-logo big">N</span><div><h2>네이버 커넥트 기능·업데이트</h2>
        <p>Npay connect에 어떤 기능이 있는지 찾아보세요. 네이버 대리점 가이드가 바뀌면 자동으로 반영됩니다.${latest ? ` · 최신 <b>v${esc(latest.version)}</b> (${esc(String(latest.released || '').replace(/-/g, '.'))})` : ''}</p></div></div>
      <form class="nv-search" id="nvf"><input type="search" name="q" value="${esc(q)}" placeholder="이 기능 있나요? 예: 지역화폐, 쿠폰, 미니 키오스크, 위챗, 가로모드" autocomplete="off"><button class="btn primary">검색</button></form>
      <div class="nv-quick">${['쿠폰', '지역화폐', '외국인 결제', '미니 키오스크', '리뷰', '지원 POS', '업데이트 방법'].map((w) => `<button type="button" data-nvq="${w}">${w}</button>`).join('')}</div>
    </section>
    ${q ? '' : `<div class="nv-tabs">${NV_TABS.map(([k, l]) => `<button type="button" class="${tab === k ? 'on' : ''}" data-nvt="${k}">${l} <em>${all.filter((r) => r.kind === k).length}</em></button>`).join('')}
      <span class="sp"></span><a class="btn small ghost" href="https://guide.naverfincorp.com/partner" target="_blank" rel="noopener">네이버 대리점 가이드 </a>${isSuper() ? '<button type="button" class="btn small primary" id="nvAdd">＋ 항목 추가</button>' : ''}</div>`}
    <div class="nv-content">${content}</div>`;
  bindCrumbs(el);
  el.querySelector('#nvf').onsubmit = (e) => { e.preventDefault(); st.nvQ = cleanQ(e.target.q.value); st.nvOpen = null; render(); };
  el.querySelectorAll('[data-nvq]').forEach((b) => b.onclick = () => { st.nvQ = b.dataset.nvq; render(); });
  const clr = el.querySelector('#nvClr'); if (clr) clr.onclick = () => { st.nvQ = ''; render(); };
  el.querySelectorAll('[data-nvt]').forEach((b) => b.onclick = () => { st.nvTab = b.dataset.nvt; render(); });
  el.querySelectorAll('[data-nvc]').forEach((b) => b.onclick = () => { st.nvCat = b.dataset.nvc; render(); });
  el.querySelectorAll('.nv-card').forEach((c) => c.onclick = (e) => { if (e.target.closest('a,button')) return; c.classList.toggle('open'); });
  const add = el.querySelector('#nvAdd'); if (add) add.onclick = () => nvDialog({ kind: tab === 'update' ? 'update' : tab === 'notice' ? 'notice' : 'feature', cat: st.nvCat && st.nvCat !== '전체' ? st.nvCat : '결제' }, el);
  el.querySelectorAll('[data-nvedit]').forEach((b) => b.onclick = () => nvDialog(all.find((r) => r.id === Number(b.dataset.nvedit)), el));
  el.querySelectorAll('[data-nvdel]').forEach((b) => b.onclick = async () => {
    const r = all.find((x) => x.id === Number(b.dataset.nvdel)); if (!r || !confirm(`'${r.title}' 항목을 삭제할까요?`)) return;
    const { error } = await sb.from('naver_features').delete().eq('id', r.id); if (error) return fail(error);
    nvCache = all.filter((x) => x.id !== r.id); toast('삭제했습니다.'); naverView(el);
  });
}
function nvDialog(r, el) {
  const isEdit = !!r.id;
  const opt = (pairs, v) => pairs.map(([k, l]) => `<option value="${esc(k)}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const w = modal(isEdit ? '항목 편집' : '네이버 커넥트 항목 추가', `
    <div class="row2"><label class="field"><span>구분</span><select name="kind">${opt(NV_TABS.map(([k, l]) => [k, l.replace(' 찾기', '').replace(' 내역', '')]), r.kind)}</select></label>
      <label class="field"><span>분류 <small>(기능일 때)</small></span><select name="cat">${opt(NV_CATS.map((c) => [c, c]), r.cat)}</select></label></div>
    <div class="row2"><label class="field"><span>버전 <small>(예: 2.9.2)</small></span><input type="text" name="version" value="${esc(r.version || '')}"></label>
      <label class="field"><span>날짜</span><input type="date" name="released" value="${esc(r.released || '')}"></label></div>
    <div class="row2"><label class="field"><span>상태</span><input type="text" name="status" list="nvst" value="${esc(r.status || '사용 가능')}"><datalist id="nvst"><option value="사용 가능"><option value="준비중"><option value="일부 POS 준비중"><option value="종료"><option value="배포"><option value="안내"></datalist></label>
      <label class="field"><span>네이버 안내 링크</span><input type="url" name="url" value="${esc(r.url || '')}" placeholder="https://guide.naverfincorp.com/..."></label></div>
    <label class="field"><span>제목</span><input type="text" name="title" required maxlength="120" value="${esc(r.title || '')}"></label>
    <div class="field"><span>내용</span>${mdEditor('body', r.body || '', 7)}</div>
    <label class="field"><span>검색어 <small>(쉼표로 구분, 다른 표현)</small></span><input type="text" name="tags" value="${esc(r.tags || '')}"></label>`,
  async (v, form) => {
    const row = { kind: v.kind, cat: v.kind === 'feature' ? v.cat : v.kind === 'update' ? '업데이트' : '공지·정책', version: v.version.trim(), released: v.released || null,
      status: v.status.trim(), url: v.url.trim(), title: v.title.trim(), body: form.body.value, tags: v.tags.trim(), updated_at: new Date().toISOString() };
    const res = isEdit ? await sb.from('naver_features').update(row).eq('id', r.id) : await sb.from('naver_features').insert(row);
    if (res.error) throw res.error;
    nvCache = null; toast(isEdit ? '저장했습니다.' : '추가했습니다.'); naverView(el);
  }, isEdit ? '저장' : '추가', true);
  bindMdEditors(w);
}

// ── 활동 기록 (v16) ─────────────────────────────────────────────
let touchedSeen = false;
async function noticeReadBox(box, nid) {
  if (!box) return;
  const { data, error } = await sb.rpc('notice_read_status', { nid });
  if (error) { box.innerHTML = '<div class="rd-head">대리점 읽음 현황 <span class="muted small">(데이터베이스 변경 v16 필요)</span></div>'; return; }
  const read = data.filter((r) => r.read_at), unread = data.filter((r) => !r.read_at);
  const pct = data.length ? Math.round(read.length / data.length * 100) : 0;
  box.innerHTML = `<div class="rd-head">대리점 읽음 현황 <b>${read.length}/${data.length}</b> <span class="rd-bar"><i style="width:${pct}%"></i></span><span class="muted small">${pct}%</span>
      ${unread.length ? '<button type="button" class="btn small" id="rdCopy">안 읽은 대리점 복사</button>' : ''}</div>
    <div class="rd-cols"><div><h5>안 읽음 ${unread.length}</h5>${unread.map((r) => `<span class="rd-chip no">${esc(r.agency_name)}<small>${esc(r.agency_code)}</small></span>`).join('') || '<span class="muted small">모두 읽었습니다 </span>'}</div>
      <div><h5>읽음 ${read.length}</h5>${read.map((r) => `<span class="rd-chip">${esc(r.agency_name)}<small>${ago(r.read_at)}${r.readers > 1 ? ` · ${r.readers}명` : ''}</small></span>`).join('') || '<span class="muted small">아직 없습니다</span>'}</div></div>
    <p class="muted small">가입한 사용자가 있는 대리점 기준 · 대리점 사용자가 공지를 열면 기록됩니다.</p>`;
  const cp = box.querySelector('#rdCopy');
  if (cp) cp.onclick = async () => { try { await navigator.clipboard.writeText(unread.map((r) => `${r.agency_name}(${r.agency_code})`).join('\n')); toast(`안 읽은 대리점 ${unread.length}곳을 복사했습니다.`); } catch { toast('복사하지 못했습니다.'); } };
}
async function viewActivity(main) {
  const { data, error } = await sb.rpc('agency_activity');
  if (error) { main.innerHTML = '<div class="card empty">대리점 활동을 보려면 데이터베이스 변경(v16_activity.sql)을 먼저 적용해야 합니다.</div>'; return; }
  const q = (st.acQ || '').trim(), f = st.acF || 'all';
  const DAY = 864e5, age = (d) => d ? (Date.now() - new Date(d).getTime()) / DAY : Infinity;
  const rows = data.map((r) => {
    const rate = r.notices_30 ? Math.round(r.read_30 / r.notices_30 * 100) : null;
    const st8 = !r.members ? 'none' : age(r.last_seen) > 30 ? 'cold' : age(r.last_seen) > 7 ? 'warm' : 'hot';
    return { ...r, rate, st8 };
  });
  const LBL = { hot: ['활발', 'ok'], warm: ['뜸함', 'todo'], cold: ['관심 필요', 'no'], none: ['미가입', 'gray'] };
  const cnt = (k) => rows.filter((r) => k === 'all' || r.st8 === k).length;
  const list = rows.filter((r) => (f === 'all' || r.st8 === f) && (!q || `${r.agency_name}${r.agency_code}${r.manager_name || ''}`.includes(q)))
    .sort((a, b) => (st.acSort === 'name' ? a.agency_name.localeCompare(b.agency_name) : (age(a.last_seen) - age(b.last_seen)) || (b.members - a.members) || a.agency_name.localeCompare(b.agency_name)));
  const joined = rows.filter((r) => r.members);
  const avg = (arr) => arr.length ? Math.round(arr.reduce((s, x) => s + x, 0) / arr.length) : 0;
  main.innerHTML = `<div class="ac">
    <div class="iss-head"><div><h2>대리점 활동</h2><p>최근 30일 기준 · 접속·공지 확인·자료 열람·문의 · ${isSuper() ? '전체 대리점' : '담당 대리점'}</p></div></div>
    <div class="iss-stats ac-stats">
      <div class="iss-stat"><b>${joined.length}<small>/${rows.length}</small></b><span>가입한 대리점</span></div>
      <div class="iss-stat ing"><b>${joined.filter((r) => age(r.last_seen) <= 7).length}</b><span>7일 내 접속</span></div>
      <div class="iss-stat r"><b>${avg(joined.filter((r) => r.rate !== null).map((r) => r.rate))}%</b><span>평균 공지 확인률</span></div>
      <div class="iss-stat e"><b>${cnt('cold')}</b><span>30일 넘게 미접속</span></div>
    </div>
    <div class="iss-tool"><div class="iss-chips">${[['all', '전체'], ['hot', '활발'], ['warm', '뜸함'], ['cold', '관심 필요'], ['none', '미가입']].map(([k, l]) => `<button type="button" class="${f === k ? 'on' : ''}" data-acf="${k}">${l} <em>${cnt(k)}</em></button>`).join('')}</div>
      <div class="iss-sort"><input type="search" id="acQ" class="ac-q" placeholder="대리점·코드·담당자" value="${esc(q)}">${[['seen', '최근 접속순'], ['name', '이름순']].map(([k, l]) => `<button type="button" class="${(st.acSort || 'seen') === k ? 'on' : ''}" data-acs="${k}">${l}</button>`).join('')}</div></div>
    <div class="card ac-tbl-wrap"><table class="tbl ac-tbl"><thead><tr><th>대리점</th><th>상태</th><th>최근 접속</th><th>공지 확인</th><th>자료 열람</th><th>문의</th><th>가입자</th>${isSuper() ? '<th>담당</th>' : ''}</tr></thead>
      <tbody>${list.map((r) => `<tr data-acag="${esc(r.agency_code)}"><td><b>${esc(r.agency_name)}</b> <small class="muted">${esc(r.agency_code)}</small></td>
        <td><span class="iss-st ${LBL[r.st8][1]}">${LBL[r.st8][0]}</span></td>
        <td>${r.last_seen ? ago(r.last_seen) : '<span class="muted">없음</span>'}</td>
        <td>${r.rate === null ? '<span class="muted">-</span>' : `<span class="ac-rate"><i style="width:${r.rate}%"></i></span> ${r.read_30}/${r.notices_30}`}</td>
        <td>${r.lib_views_30 || '<span class="muted">0</span>'}</td><td>${r.posts_30 || '<span class="muted">0</span>'}</td><td>${r.members}</td>
        ${isSuper() ? `<td class="muted small">${esc(r.manager_name || '-')}</td>` : ''}</tr>`).join('') || `<tr><td colspan="8" class="muted" style="text-align:center;padding:28px">해당하는 대리점이 없습니다.</td></tr>`}</tbody></table></div>
    <p class="muted small">상태: 활발(7일 내 접속) · 뜸함(8~30일) · 관심 필요(30일 넘게 접속 없음) · 미가입(승인된 사용자 없음). 접속 기록은 이 기능이 생긴 뒤부터 쌓입니다.</p></div>`;
  main.querySelectorAll('[data-acf]').forEach((b) => b.onclick = () => { st.acF = b.dataset.acf; render(); });
  main.querySelectorAll('[data-acs]').forEach((b) => b.onclick = () => { st.acSort = b.dataset.acs; render(); });
  const qi = main.querySelector('#acQ'); qi.onchange = () => { st.acQ = qi.value; render(); };
  main.querySelectorAll('[data-acag]').forEach((tr) => tr.onclick = () => { resetView(); Object.assign(st, { tab: 'board', agency: tr.dataset.acag }); render(); });
}

// =====================================================================
//  사용자 활동 (총관리자 전용) — 사람별 접속·공지 확인·자료 열람·문의·댓글
//  · 기존 기록(profiles.last_seen_at, notice_reads, lib_views, posts, comments)만 사용, 새 기록 없음
//  · 총관리자만 메뉴가 보이고, DB 규칙상 전체를 읽을 수 있는 것도 총관리자뿐
// =====================================================================
async function viewUserActivity(main) {
  const days = st.uaDays || 30, since = new Date(Date.now() - days * 864e5).toISOString();
  main.innerHTML = '<div class="card empty">불러오는 중…</div>';
  const [pr, nr, lv, po, cm, nt, lp] = await Promise.all([
    sb.from('profiles').select('id,contact_name,email,role,status,agency_code,agency_role,requested_role,requested_name,last_seen_at,created_at').eq('status', 'approved'),
    sb.from('notice_reads').select('user_id,notice_id,read_at').gte('read_at', since),
    sb.from('lib_views').select('user_id,page_id,viewed_at').gte('viewed_at', since),
    sb.from('posts').select('id,author_id,title,agency_code,kind,created_at').gte('created_at', since),
    sb.from('comments').select('id,author_id,post_id,body,created_at').gte('created_at', since),
    sb.from('notices').select('id,title'),
    sb.from('lib_pages').select('id,title'),
  ]);
  const err = [pr, nr, lv, po, cm].find((r) => r.error); if (err) throw err.error;
  const nTitle = new Map((nt.data || []).map((x) => [x.id, x.title])), lTitle = new Map((lp.data || []).map((x) => [x.id, x.title]));
  const pTitle = new Map((po.data || []).map((x) => [x.id, x.title]));
  const agName = (c) => agencies.find((a) => a.code === c)?.name || '';
  const kindOf = (u) => u.role === 'admin' ? '총관리자' : u.role === 'manager' ? '본사 담당자' : u.requested_role === 'prospect' && !u.agency_code ? '신규 대리점' : u.agency_role === 'owner' ? '대표자' : '직원';
  const ev = new Map(); const push = (uid, e) => { if (!uid) return; if (!ev.has(uid)) ev.set(uid, []); ev.get(uid).push(e); };
  (nr.data || []).forEach((r) => push(r.user_id, { t: r.read_at, k: 'n', l: `공지 확인 · ${nTitle.get(r.notice_id) || '(삭제된 공지)'}` }));
  (lv.data || []).forEach((r) => push(r.user_id, { t: r.viewed_at, k: 'l', l: `자료 열람 · ${lTitle.get(r.page_id) || '(삭제된 자료)'}` }));
  (po.data || []).forEach((r) => push(r.author_id, { t: r.created_at, k: 'p', l: `글 작성 · ${r.title}` }));
  (cm.data || []).forEach((r) => push(r.author_id, { t: r.created_at, k: 'c', l: `↳ 댓글 · ${pTitle.get(r.post_id) || '문의'} — ${String(r.body || '').replace(/\s+/g, ' ').slice(0, 40)}` }));
  const DAY = 864e5, age = (d) => d ? (Date.now() - new Date(d).getTime()) / DAY : Infinity;
  const rows = (pr.data || []).map((u) => {
    const e = ev.get(u.id) || [], c = (k) => e.filter((x) => x.k === k).length;
    const last = [u.last_seen_at, ...e.map((x) => x.t)].filter(Boolean).sort().pop() || null;
    return { u, kind: kindOf(u), ag: u.agency_code ? `${u.agency_code} ${agName(u.agency_code)}` : (u.requested_name || (u.role === 'agency' ? '' : '본사')), last, n: c('n'), l: c('l'), p: c('p'), c: c('c'), total: e.length, st8: age(last) <= 7 ? 'hot' : age(last) <= 30 ? 'warm' : last ? 'cold' : 'none' };
  });
  const f = st.uaF || 'agency', q = (st.uaQ || '').trim();
  const inF = (r) => f === 'all' || (f === 'agency' ? !['총관리자', '본사 담당자'].includes(r.kind) : f === 'hq' ? ['총관리자', '본사 담당자'].includes(r.kind) : r.st8 === f);
  const list = rows.filter((r) => inF(r) && (!q || `${r.u.contact_name || ''}${r.u.email}${r.ag}`.includes(q)))
    .sort((a, b) => st.uaSort === 'act' ? (b.total - a.total) || (age(a.last) - age(b.last)) : st.uaSort === 'name' ? (a.u.contact_name || '').localeCompare(b.u.contact_name || '') : (age(a.last) - age(b.last)) || (b.total - a.total));
  const ag = rows.filter((r) => !['총관리자', '본사 담당자'].includes(r.kind));
  const LBL = { hot: ['7일 내', 'ok'], warm: ['8~30일', 'todo'], cold: ['30일+', 'no'], none: ['접속 없음', 'gray'] };
  const cnt = (k) => rows.filter((r) => (k === 'agency' ? !['총관리자', '본사 담당자'].includes(r.kind) : k === 'hq' ? ['총관리자', '본사 담당자'].includes(r.kind) : k === 'all' || r.st8 === k)).length;
  const sel = st.uaUser && rows.find((r) => r.u.id === st.uaUser);
  main.innerHTML = `<div class="ac">
    <div class="iss-head"><div><h2>사용자 활동</h2><p>사람별 접속·공지 확인·자료 열람·문의·댓글 · 최근 ${days}일 · <b>총관리자만 볼 수 있습니다</b></p></div>
      <div class="iss-sort">${[7, 30, 90].map((d) => `<button type="button" class="${days === d ? 'on' : ''}" data-uad="${d}">${d}일</button>`).join('')}</div></div>
    <div class="iss-stats ac-stats">
      <div class="iss-stat"><b>${ag.length}</b><span>대리점 사용자</span></div>
      <div class="iss-stat ing"><b>${ag.filter((r) => r.st8 === 'hot').length}</b><span>7일 내 접속</span></div>
      <div class="iss-stat r"><b>${ag.filter((r) => r.total).length}</b><span>${days}일 내 활동 기록 있음</span></div>
      <div class="iss-stat e"><b>${ag.filter((r) => r.st8 === 'cold' || r.st8 === 'none').length}</b><span>30일 넘게 미접속·접속 없음</span></div>
    </div>
    <div class="iss-tool"><div class="iss-chips">${[['agency', '대리점 사용자'], ['hq', '본사'], ['all', '전체'], ['hot', '7일 내'], ['warm', '8~30일'], ['cold', '30일+'], ['none', '접속 없음']].map(([k, l]) => `<button type="button" class="${f === k ? 'on' : ''}" data-uaf="${k}">${l} <em>${cnt(k)}</em></button>`).join('')}</div>
      <div class="iss-sort"><input type="search" id="uaQ" class="ac-q" placeholder="이름·이메일·대리점" value="${esc(q)}">${[['seen', '최근 접속순'], ['act', '활동 많은 순'], ['name', '이름순']].map(([k, l]) => `<button type="button" class="${(st.uaSort || 'seen') === k ? 'on' : ''}" data-uas="${k}">${l}</button>`).join('')}</div></div>
    <div class="ua-wrap ${sel ? 'with' : ''}">
    <div class="card ac-tbl-wrap"><table class="tbl ac-tbl ua-tbl"><thead><tr><th>사용자</th><th>대리점</th><th>최근 접속</th><th>공지 확인</th><th>자료 열람</th><th>글</th><th>댓글</th></tr></thead>
      <tbody>${list.map((r) => `<tr data-uau="${r.u.id}" class="${sel && sel.u.id === r.u.id ? 'on' : ''}"><td><b>${esc(r.u.contact_name || '-')}</b> <small class="muted">${esc(r.kind)}</small><div class="muted small">${esc(r.u.email)}</div></td>
        <td>${esc(r.ag || '-')}</td>
        <td><span class="iss-st ${LBL[r.st8][1]}">${LBL[r.st8][0]}</span> <small class="muted">${r.last ? ago(r.last) : ''}</small></td>
        <td>${r.n || '<span class="muted">0</span>'}</td><td>${r.l || '<span class="muted">0</span>'}</td><td>${r.p || '<span class="muted">0</span>'}</td><td>${r.c || '<span class="muted">0</span>'}</td></tr>`).join('') || '<tr><td colspan="7" class="muted" style="text-align:center;padding:28px">해당하는 사용자가 없습니다.</td></tr>'}</tbody></table></div>
    ${sel ? `<div class="card ua-detail"><div class="ua-dh"><div><b>${esc(sel.u.contact_name || '-')}</b> <small class="muted">${esc(sel.kind)} · ${esc(sel.ag || '')}</small>
        <div class="muted small">${esc(sel.u.email)} · 가입 ${fmt(sel.u.created_at).slice(0, 10)} · 최근 접속 ${sel.last ? fmt(sel.last) : '없음'}</div></div><button type="button" class="link" data-uax>닫기 ✕</button></div>
      <div class="ua-tl">${(ev.get(sel.u.id) || []).sort((a, b) => (a.t < b.t ? 1 : -1)).slice(0, 100).map((x) => `<div class="ua-ev"><span class="ua-t">${fmt(x.t).slice(5, 16)}</span><span>${esc(x.l)}</span></div>`).join('') || `<p class="muted">최근 ${days}일 동안 기록된 활동이 없습니다.</p>`}</div></div>` : ''}
    </div>
    <p class="muted small">공지 확인·자료 열람은 대리점 계정만 기록됩니다(본사 계정은 접속·글·댓글만). 자료 열람은 같은 날 같은 자료를 여러 번 열어도 1번으로 셉니다. 기록은 각 기능이 생긴 뒤부터 쌓입니다.</p></div>`;
  main.querySelectorAll('[data-uad]').forEach((b) => b.onclick = () => { st.uaDays = Number(b.dataset.uad); render(); });
  main.querySelectorAll('[data-uaf]').forEach((b) => b.onclick = () => { st.uaF = b.dataset.uaf; render(); });
  main.querySelectorAll('[data-uas]').forEach((b) => b.onclick = () => { st.uaSort = b.dataset.uas; render(); });
  main.querySelectorAll('[data-uau]').forEach((tr) => tr.onclick = () => { st.uaUser = st.uaUser === tr.dataset.uau ? null : tr.dataset.uau; render(); });
  main.querySelector('[data-uax]')?.addEventListener('click', () => { st.uaUser = null; render(); });
  const qi = main.querySelector('#uaQ'); qi.onchange = () => { st.uaQ = qi.value; render(); };
}

// =====================================================================
//  정산·지급 자료 (v17) — 본사 일괄 업로드 / 대리점 대표자만 열람
// =====================================================================
const DOC_KINDS = ['정산', '지급내역', '지급차감', '세금계산서', '기타'];
const kb = (n) => !n ? '' : n > 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;
const ymNow = (off = 0) => { const d = new Date(); d.setMonth(d.getMonth() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
async function docDownload(d) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(d.storage_path, 120, { download: d.file_name });
  if (error) return fail(error);
  if (!isAdmin() && !d.first_viewed_at) sb.rpc('mark_doc_viewed', { did: d.id }).then(() => {});
  window.location.href = data.signedUrl;
}
function docRowsHtml(list, admin) {
  return list.map((d) => `<div class="doc-row" data-did="${d.id}">
      <span class="doc-kind k${DOC_KINDS.indexOf(d.kind) + 1}">${esc(d.kind)}</span>
      <span class="doc-t"><span class="doc-tt">${fileIcon(d.file_name)} ${esc(d.title)}${!admin && !d.first_viewed_at ? ' <em class="doc-new">NEW</em>' : ''}</span><small>${esc(d.file_name)} · ${kb(d.size)}${d.note ? ' · ' + esc(d.note) : ''}</small></span>
      ${admin ? `<span class="doc-ag">${esc(agencyName(d.agency_code))} <small>${esc(d.agency_code)}</small></span><span class="doc-seen ${d.first_viewed_at ? 'ok' : ''}">${d.first_viewed_at ? '✓ 확인 ' + ago(d.first_viewed_at) : '미확인'}</span>` : `<span class="doc-d">${ago(d.created_at)}</span>`}
      <button type="button" class="btn small" data-ddl="${d.id}">받기</button>
      ${admin ? `<button type="button" class="link danger" data-ddel="${d.id}">삭제</button>` : ''}</div>`).join('');
}
async function viewSettle(main) {
  if (NS_ON && (st.sSeg || 'naver') === 'naver') {
    main.innerHTML = `<div class="iss-head"><div><h2>정산·지급</h2><p>우리 대리점의 네이버 커넥트 정산 내역입니다.</p></div></div>${settleSeg('naver')}<div id="nsBox"></div>`;
    bindSettleSeg(main); return naverAgencyView(main.querySelector('#nsBox'), me.agency_code);
  }
  const { data, error } = await sb.from('agency_docs').select('*').order('period', { ascending: false }).order('created_at', { ascending: false });
  if (error) { main.innerHTML = '<div class="card empty">정산·지급 자료를 불러오지 못했습니다.</div>'; return; }
  const periods = [...new Set(data.map((d) => d.period))];
  const fresh = data.filter((d) => !d.first_viewed_at).length;
  main.innerHTML = `<div class="iss-head"><div><h2>정산·지급 자료</h2><p>본사가 올린 우리 대리점의 정산서·지급내역입니다.${fresh ? ` · <b class="hl">새 자료 ${fresh}건</b>` : ''}</p></div></div>${settleSeg('files')}
    ${periods.length ? periods.map((p) => `<section class="card doc-sec"><h3>${esc(p.replace('-', '년 '))}월 <small class="muted">${data.filter((d) => d.period === p).length}건</small></h3>
      ${docRowsHtml(data.filter((d) => d.period === p), false)}</section>`).join('') : '<div class="card empty">아직 올라온 정산·지급 자료가 없습니다.</div>'}
    <p class="muted small">자료 내용이 다르거나 궁금한 점은 1:1 문의로 남겨 주세요.</p>`;
  bindSettleSeg(main);
  main.querySelectorAll('[data-ddl]').forEach((b) => b.onclick = () => { const d = data.find((x) => x.id === Number(b.dataset.ddl)); docDownload(d); d.first_viewed_at = d.first_viewed_at || new Date().toISOString(); b.closest('.doc-row').querySelector('.new')?.remove(); });
}
// 파일 이름(또는 엑셀 안의 '대리점코드' 칸)으로 대리점 찾기
async function guessAgency(file) {
  const norm = (t) => String(t || '').replace(/\(주\)|㈜|주식회사|유한회사|\(유\)|[\s·_\-().]/g, '').toLowerCase();
  const nm = norm(file.name.replace(/\.[^.]+$/, ''));
  const nums = (file.name.match(/\d+/g) || []).filter((n) => n.length <= 5);
  let hits = agencies.filter((a) => nums.includes(String(a.code)));
  if (hits.length !== 1) { const byName = agencies.filter((a) => norm(a.name).length >= 2 && nm.includes(norm(a.name))); if (byName.length === 1) hits = byName; else if (!hits.length) hits = byName; }
  if (hits.length === 1) return { code: hits[0].code, how: '파일명' };
  if (XLS_EXT.test(file.name) && file.size < 15e6) {
    try {
      const XLSX = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs');
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', sheetRows: 40 });
      const codes = new Set(agencies.map((a) => String(a.code)));
      for (const sn of wb.SheetNames.slice(0, 3)) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false });
        for (let r = 0; r < rows.length; r++) {
          const c = (rows[r] || []).findIndex((v) => /대리점\s*코드|대리점코드|대리점번호/.test(String(v || '')));
          if (c >= 0) { const v = rows.slice(r + 1).map((x) => String((x || [])[c] || '').trim()).find((x) => codes.has(x)); if (v) return { code: v, how: '엑셀 대리점코드' }; }
        }
      }
    } catch { /* 엑셀을 못 읽으면 직접 선택 */ }
  }
  return { code: hits.length ? '' : '', how: hits.length > 1 ? `후보 ${hits.length}곳, 직접 선택` : '직접 선택' };
}
async function viewSettleAdmin(main) {
  if (NS_ON && (st.sSeg || 'naver') === 'naver') {
    main.innerHTML = `<div class="iss-head"><div><h2>정산·지급</h2><p>원본 엑셀을 올리면 대리점코드별로 나눠 저장합니다. <b>공개</b>한 달만 해당 대리점 대표자에게 보입니다.</p></div></div>${settleSeg('naver')}<div id="nsBox"></div>`;
    bindSettleSeg(main); return naverAdminView(main.querySelector('#nsBox'));
  }
  const per = st.sdP || ymNow(-1);
  const { data, error } = await sb.from('agency_docs').select('*').eq('period', per).order('agency_code').order('created_at');
  if (error) { main.innerHTML = '<div class="card empty">정산 자료를 쓰려면 데이터베이스 변경(v17_agency_docs.sql)을 먼저 적용해야 합니다.</div>'; return; }
  const q = (st.sdQ || '').trim();
  const list = data.filter((d) => !q || `${agencyName(d.agency_code)}${d.agency_code}${d.title}`.includes(q));
  const got = new Set(data.map((d) => d.agency_code)), seenN = data.filter((d) => d.first_viewed_at).length;
  const agOpts = `<option value="">— 대리점 선택 —</option>${agencies.map((a) => `<option value="${esc(a.code)}">${esc(a.code)} · ${esc(a.name)}</option>`).join('')}`;
  main.innerHTML = `<div class="iss-head"><div><h2>정산·지급 자료</h2><p>대리점별 정산서·지급내역을 올리면 해당 대리점 <b>대표자</b>만 볼 수 있습니다. 대리점에는 '새 정산·지급 자료' 알림이 뜹니다.</p></div></div>${settleSeg('files')}
    <section class="card sd-up">
      <h3>자료 올리기</h3>
      <div class="sd-opts"><label>정산월 <input type="month" id="sdPer" value="${esc(per)}"></label>
        <label>구분 <select id="sdKind">${DOC_KINDS.map((k) => `<option>${k}</option>`).join('')}</select></label>
        <label class="grow">메모 <input type="text" id="sdNote" placeholder="(선택) 예: 11/25 정산분"></label></div>
      <label class="sd-drop" id="sdDrop"><input type="file" id="sdFiles" multiple hidden><b>파일을 여기로 끌어다 놓거나 눌러서 선택</b><span>여러 개 한 번에 가능 · 파일명의 대리점코드·대리점명이나 엑셀 안 '대리점코드' 칸으로 대리점을 자동으로 찾습니다</span></label>
      <div id="sdQueue"></div>
    </section>
    <div class="iss-tool"><div class="iss-chips"><span class="sd-sum">${esc(per)} · ${got.size}개 대리점 · ${data.length}건 · 대표자 확인 ${seenN}/${data.length}</span></div>
      <div class="iss-sort"><input type="month" id="sdView" value="${esc(per)}" class="ac-q"><input type="search" id="sdQ" class="ac-q" placeholder="대리점·파일 찾기" value="${esc(q)}"></div></div>
    <section class="card doc-sec">${list.length ? docRowsHtml(list, true) : '<div class="h-empty">이 달에 올린 자료가 없습니다.</div>'}</section>`;
  const queue = []; const qBox = main.querySelector('#sdQueue');
  const drawQ = () => {
    qBox.innerHTML = !queue.length ? '' : `<table class="tbl sd-q"><thead><tr><th>파일</th><th>대리점</th><th>찾은 방법</th><th></th></tr></thead><tbody>${queue.map((x, i) => `<tr>
        <td>${fileIcon(x.file.name)} ${esc(x.file.name)} <small class="muted">${kb(x.file.size)}</small></td>
        <td><select data-qi="${i}" class="${x.code ? '' : 'need'}">${agOpts}</select></td><td class="muted small">${esc(x.how)}</td>
        <td><button type="button" class="link danger" data-qx="${i}">빼기</button></td></tr>`).join('')}</tbody></table>
      <div class="sd-go"><span class="muted small">${queue.filter((x) => x.code).length}/${queue.length}개 대리점 지정됨</span><button type="button" class="btn primary" id="sdGo">${queue.length}개 올리기</button></div>`;
    qBox.querySelectorAll('[data-qi]').forEach((s) => { s.value = queue[+s.dataset.qi].code || ''; s.onchange = () => { queue[+s.dataset.qi].code = s.value; queue[+s.dataset.qi].how = '직접 선택'; drawQ(); }; });
    qBox.querySelectorAll('[data-qx]').forEach((b) => b.onclick = () => { queue.splice(+b.dataset.qx, 1); drawQ(); });
    const go = qBox.querySelector('#sdGo'); if (go) go.onclick = upload;
  };
  const add = async (files) => {
    for (const f of files) { const g = await guessAgency(f); queue.push({ file: f, code: g.code, how: g.code ? g.how : g.how }); }
    drawQ();
  };
  const upload = async () => {
    const miss = queue.filter((x) => !x.code).length;
    if (miss) return toast(`대리점을 정하지 않은 파일이 ${miss}개 있습니다.`);
    const period = main.querySelector('#sdPer').value, kind = main.querySelector('#sdKind').value, note = main.querySelector('#sdNote').value.trim();
    if (!period) return toast('정산월을 선택하세요.');
    const btn = qBox.querySelector('#sdGo'); btn.disabled = true;
    let ok = 0;
    try {
      for (const x of queue) {
        btn.textContent = `올리는 중… ${ok + 1}/${queue.length}`;
        const ext = (x.file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
        const path = `${x.code}/settle/${crypto.randomUUID()}${ext}`;
        const up = await sb.storage.from(BUCKET).upload(path, x.file, { contentType: x.file.type || 'application/octet-stream' });
        if (up.error) throw up.error;
        const ins = await sb.from('agency_docs').insert({ agency_code: x.code, period, kind, note, title: `${period.replace('-', '년 ')}월 ${kind}`, file_name: x.file.name, storage_path: path, size: x.file.size, uploaded_by: me.contact_name || me.email });
        if (ins.error) { await sb.storage.from(BUCKET).remove([path]); throw ins.error; }
        ok++;
      }
      toast(`${ok}개 파일을 올렸습니다.`); st.sdP = period; render();
    } catch (e) { fail(e); btn.disabled = false; btn.textContent = `남은 ${queue.length - ok}개 다시 올리기`; queue.splice(0, ok); drawQ(); }
  };
  const inp = main.querySelector('#sdFiles'), drop = main.querySelector('#sdDrop');
  inp.onchange = () => { add([...inp.files]); inp.value = ''; };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); add([...e.dataTransfer.files]); };
  main.querySelector('#sdView').onchange = (e) => { st.sdP = e.target.value; render(); };
  main.querySelector('#sdPer').onchange = (e) => { if (!queue.length) { st.sdP = e.target.value; render(); } };
  const qi = main.querySelector('#sdQ'); qi.onchange = () => { st.sdQ = qi.value; render(); };
  bindSettleSeg(main);
  main.querySelectorAll('[data-ddl]').forEach((b) => b.onclick = () => docDownload(data.find((x) => x.id === Number(b.dataset.ddl))));
  main.querySelectorAll('[data-ddel]').forEach((b) => b.onclick = async () => {
    const d = data.find((x) => x.id === Number(b.dataset.ddel)); if (!d || !confirm(`${agencyName(d.agency_code)} · ${d.file_name}\n이 자료를 삭제할까요? 대리점에서도 사라집니다.`)) return;
    await sb.storage.from(BUCKET).remove([d.storage_path]);
    const { error: e } = await sb.from('agency_docs').delete().eq('id', d.id); if (e) return fail(e);
    toast('삭제했습니다.'); render();
  });
}

// ---------- 네이버 커넥트 정산 (v30) ----------
const NS_KINDS = [['ded', '설치·장비 정산'], ['install', '설치수수료'], ['excellent', '우수·부스팅'], ['special', '특별 인센티브'], ['maint', '유지보수료']];
const nW = (n) => `${Math.round(Number(n) || 0).toLocaleString('ko-KR')}`;
// 부가세: 지급분은 네이버 집계의 부가세 그대로, 설치수수료·장비값·조정은 10%
// 설치수수료 − 장비값: 지급차감 파일이 반영된 달(v35)은 실제 차감 금액 + 차감 파일에 없는 장비(결합 세트 등)의 설치수수료
const nsDed = (r) => r.ded != null;
// 지급차감 파일이 아직 없는 달은 설치수수료·장비값을 0으로 두고 '월말 반영 예정'으로 안내 (v38: 확정분만)
const nsInst = (r) => nsDed(r) ? (r.ded || 0) + (r.inst_rest || 0) : 0;
const NS_DED_WAIT = '설치수수료·장비값 정산(지급차감)은 월말에 반영될 예정입니다. 지금 금액은 인센티브·유지보수료만 더한 금액입니다.';
const nsVat = (r) => (r.pay_vat ?? Math.round(r.pay * 0.1)) + Math.round((nsInst(r) + (r.adj || 0)) * 0.1);
const nsTot = (r) => (r.final || 0) + nsVat(r);
// 최종(공급가액)은 화면에서 다시 계산 — 지급차감 전 달은 설치수수료·장비값 제외 (DB v38과 같은 식)
const nsFix = (r) => { r.final = (r.pay || 0) + nsInst(r) + (r.adj || 0); return r; };
const nSign = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + nW(Math.abs(n));
// 네이버 정산: 실서비스 공개 (12/4). 대리점에는 본사가 '공개'한 달만 보임
const NS_ON = true;
const settleSeg = (cur) => !NS_ON ? '' : `<div class="ns-tabs">${[['naver', '네이버 커넥트 정산'], ['files', '정산 파일']].map(([k, l]) => `<button type="button" data-sseg="${k}" class="${cur === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
const bindSettleSeg = (el) => el.querySelectorAll('[data-sseg]').forEach((b) => b.onclick = () => { st.sSeg = b.dataset.sseg; render(); });
let nsXLSX = null;
const loadXLSX = async () => (nsXLSX ||= await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs'));

// 선 아이콘 (이모지 대신, 글자색을 따라감)
const ICO = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
  megaphone: '<path d="M3 11v2a1 1 0 0 0 1 1h3l6 4V6L7 10H4a1 1 0 0 0-1 1Z"/><path d="M17 8a5 5 0 0 1 0 8"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14"/><path d="M12 17h.01"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.3A8 8 0 1 1 21 12Z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7"/><path d="M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
  pen: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  won: '<path d="M4 6l3.5 12L12 8l4.5 10L20 6"/><path d="M3 11h18"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  box: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5"/><path d="M12 12v9"/>',
};
const ico = (n) => `<svg class="ic" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICO[n] || ''}</svg>`;

// 정산 엑셀 내려받기 (서식 포함 — ExcelJS)
let nsExcelJS = null;
const loadExcelJS = () => nsExcelJS ||= new Promise((ok, no) => {
  if (window.ExcelJS) return ok(window.ExcelJS);
  const s = document.createElement('script'); s.src = 'vendor/exceljs.min.js';
  s.onload = () => ok(window.ExcelJS); s.onerror = () => { nsExcelJS = null; no(new Error('엑셀 도구를 불러오지 못했습니다. 잠시 후 다시 눌러 주세요.')); };
  document.head.appendChild(s);
});
// 화면 '항목별 내역'과 같은 줄 [항목, 대상, 금액]
const nsSumRows = (r) => [
  ...(r.items || []).filter((i) => i.amt).map((i) => [i.label, i.round ? `${i.round}차` : i.cnt ? `${i.cnt}곳` : '', Math.round(i.amt)]),
  ...(nsDed(r)
    ? [...(r.ded_n || r.ded ? [['설치수수료·장비값 정산 (Npay 단독)', `${r.ded_n}대`, r.ded]] : []), ...(r.inst_rest ? [['설치수수료 (결합 세트 등)', '장비값은 구매 때 선납', r.inst_rest]] : [])]
    : r.inst_fee || r.inst_units ? [['설치수수료·장비값 정산', `설치 ${r.inst_units}대`, '월말 반영 예정']] : []),
  ...(r.adj ? [['본사 조정', r.adj_note || '', r.adj]] : [])];
// 소급분(s: 원래 지급일이 있는 줄) 합계
const nsRetro = (rows) => { const x = (rows || []).filter((y) => y.s); if (!x.length) return null;
  const ms = [...new Set(x.map((y) => Number(String(y.s).slice(5, 7))))].sort((a, b) => a - b); return { n: x.length, a: x.reduce((t, y) => t + y.a, 0), label: `${ms.join('·')}월 과다 차감 소급 지급` }; };
// 원본 양식 정산 파일 + '설치·장비 정산' 시트 (요약 + 그 달 지급차감 장비 목록, 자기 대리점 것만)
async function nsAddDedSheet(blob, r, code) {
  const [EJ, dd] = await Promise.all([loadExcelJS(), sb.from('naver_settle_ded').select('rows,pay_date').eq('month', r.month).eq('agency_code', code).maybeSingle()]);
  if (dd.error) throw dd.error;
  const wb = new EJ.Workbook(); await wb.xlsx.load(await blob.arrayBuffer());
  const ws = wb.addWorksheet('설치·장비 정산', { views: [{ state: 'frozen', ySplit: 13 }] });
  const FONT = { name: '맑은 고딕', size: 10 }, MON = '#,##0;[Red]-#,##0', NAVY = 'FF1F3A5F', LINE = { style: 'thin', color: { argb: 'FFD0D6DE' } };
  const ml = `${r.month.slice(0, 4)}년 ${Number(r.month.slice(5))}월`, nm = r.name || agencyName(code);
  const rows = dd.data?.rows || [], pd = dd.data?.pay_date ? String(dd.data.pay_date).slice(2).replace(/-/g, '.') : '';
  ws.columns = [{ width: 30 }, { width: 14 }, { width: 12 }, { width: 20 }, { width: 14 }, { width: 10 }, { width: 10 }, { width: 14 }, { width: 12 }, { width: 30 }];
  ws.mergeCells(1, 1, 1, 10); ws.getCell(1, 1).value = `${nm} (${code}) · ${ml} 설치수수료·장비값 정산${pd ? ` (${pd} 정산분)` : ''}`;
  ws.getCell(1, 1).font = { ...FONT, size: 13, bold: true, color: { argb: NAVY } };
  ws.mergeCells(2, 1, 2, 10); ws.getCell(2, 1).value = '금액은 공급가액(부가세 별도), 원 · 장비 1대마다 설치수수료에서 장비값을 뺀 실제 지급·차감 금액';
  ws.getCell(2, 1).font = { ...FONT, color: { argb: 'FF6B7280' } };
  const rt = nsRetro(rows);
  const sum = [['인센티브·유지보수료 (네이버 지급)', r.pay || 0], [`설치수수료·장비값 정산 (Npay 단독 ${((r.ded_n || 0) - (rt?.n || 0)).toLocaleString('ko-KR')}대)`, (r.ded || 0) - (rt?.a || 0)],
    ...(rt ? [[`${rt.label} (${rt.n.toLocaleString('ko-KR')}대)`, rt.a]] : []),
    ...(r.inst_rest ? [['설치수수료 (결합 세트 등)', r.inst_rest]] : []), ...(r.adj ? [[`본사 조정${r.adj_note ? ` (${r.adj_note})` : ''}`, r.adj]] : []),
    ['최종 (공급가액)', r.final || 0], ['부가세', nsVat(r)], ['최종 (부가세 포함)', nsTot(r)]];
  sum.forEach(([l, v], i) => {
    const row = ws.getRow(4 + i); row.getCell(1).value = l; row.getCell(2).value = v;
    row.getCell(1).font = { ...FONT, bold: /^최종/.test(l) }; row.getCell(2).font = { ...FONT, bold: /^최종/.test(l) }; row.getCell(2).numFmt = MON;
    [1, 2].forEach((c) => { row.getCell(c).border = { top: LINE, bottom: LINE, left: LINE, right: LINE }; });
  });
  const H = ['가맹점명', '사업자번호', '첫 결제일', '장비(하나시스 고유번호)', '금액', '선/후결제', '설치여부', '출고일', '기종', '사유·비고'];
  const hr = ws.getRow(13);
  H.forEach((h, i) => { const x = hr.getCell(i + 1); x.value = h; x.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }; x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; x.alignment = { horizontal: 'center' }; });
  const bizF = (b) => { const d = String(b || '').replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : String(b || ''); };
  const dF = (d) => (d ? String(d).replace(/-/g, '.') : '');
  rows.forEach((x, n) => {
    const row = ws.getRow(14 + n);
    [x.m, bizF(x.b), dF(x.f), x.d, x.a, x.p ? `${x.p}결제` : '', x.i, dF(x.sd), x.md, x.n].forEach((v, i) => {
      const c = row.getCell(i + 1); c.value = v ?? ''; c.font = FONT; c.border = { top: LINE, bottom: LINE, left: LINE, right: LINE };
      if (i === 4) c.numFmt = MON;
    });
  });
  const tr = ws.getRow(14 + rows.length); tr.getCell(1).value = `합계 ${rows.length.toLocaleString('ko-KR')}대`; tr.getCell(5).value = rows.reduce((t, x) => t + (x.a || 0), 0);
  tr.getCell(1).font = { ...FONT, bold: true }; tr.getCell(5).font = { ...FONT, bold: true }; tr.getCell(5).numFmt = MON;
  if (rows.length) ws.autoFilter = { from: { row: 13, column: 1 }, to: { row: 13 + rows.length, column: 10 } };
  return new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
async function nsExport(btn, { r, code, all, merged, kinds }) {
  const t0 = btn.textContent; btn.disabled = true; btn.textContent = '만드는 중…';
  // 원본 양식 그대로인 대리점별 파일이 있으면 그것을 내려받음 (12/10 사용자 요청 — scripts/naver_split.py로 미리 만들어 둠)
  try {
    const url = await signedUrl(`${code}/settle/naver/${r.month}.xlsx`);
    const res = await fetch(url);
    if (res.ok) {
      let blob = await res.blob();
      // 지급차감 반영 달: 원본 시트 뒤에 '설치·장비 정산' 시트를 붙임 (12/21 사용자 요청) — 실패하면 원본만
      if (nsDed(r)) { try { blob = await nsAddDedSheet(blob, r, code); } catch (e) { console.warn('설치·장비 정산 시트 추가 실패', e); } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
      a.download = `네이버정산_${r.month.replace('-', '.')}_${(r.name || agencyName(code) || code).replace(/[\\/:*?"<>|]/g, '')}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      btn.disabled = false; btn.textContent = t0; return;
    }
  } catch { /* 없으면 아래에서 새로 만듦 */ }
  try {
    const EJ = await loadExcelJS(), wb = new EJ.Workbook();
    wb.creator = 'KICC 파트너센터'; wb.created = new Date();
    const ml = `${r.month.slice(0, 4)}년 ${Number(r.month.slice(5))}월`, nm = r.name || agencyName(code);
    const NAVY = 'FF1F3A5F', GRAY = 'FFF3F5F8', BLUE = 'FFE8F0FB', LINE = { style: 'thin', color: { argb: 'FFD0D6DE' } };
    const MON = '#,##0;[Red]-#,##0', FONT = { name: '맑은 고딕', size: 10 };
    const bizF = (b) => { const d = String(b || '').replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : String(b || ''); };
    const dF = (f) => (f ? String(f).replace(/-/g, '.') : '');
    const sheetName = (l) => l.replace(/[\\/?*[\]:]/g, '·').slice(0, 31);
    // 표 하나: 제목 2줄 + 머리글 + 데이터 + 합계
    const table = (title, cols, data, { sumCols = [], note = '' } = {}) => {
      const ws = wb.addWorksheet(sheetName(title), { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 } });
      ws.columns = cols.map((c) => ({ key: c.k, width: c.w }));
      ws.mergeCells(1, 1, 1, cols.length); ws.getCell(1, 1).value = `${nm} (${code}) · ${ml} 네이버 커넥트 정산 — ${title}`;
      ws.getCell(1, 1).font = { ...FONT, size: 13, bold: true, color: { argb: NAVY } };
      ws.mergeCells(2, 1, 2, cols.length); ws.getCell(2, 1).value = note || `${data.length.toLocaleString('ko-KR')}건 · 금액은 공급가액(부가세 별도), 원`;
      ws.getCell(2, 1).font = { ...FONT, color: { argb: 'FF6B7280' } };
      const hr = ws.getRow(4); cols.forEach((c, i) => { const x = hr.getCell(i + 1); x.value = c.h; x.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }; x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; x.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }; x.border = { top: LINE, bottom: LINE, left: LINE, right: LINE }; });
      hr.height = 22;
      data.forEach((d, n) => {
        const row = ws.getRow(5 + n);
        cols.forEach((c, i) => {
          const x = row.getCell(i + 1); x.value = d[c.k] ?? ''; x.font = FONT; x.border = { top: LINE, bottom: LINE, left: LINE, right: LINE };
          if (c.money) { x.numFmt = MON; x.alignment = { horizontal: 'right' }; } else if (c.num) { x.numFmt = '#,##0'; x.alignment = { horizontal: 'right' }; } else x.alignment = { horizontal: c.center ? 'center' : 'left', vertical: 'middle' };
          if (n % 2) x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRAY } };
        });
      });
      const last = 4 + data.length;
      if (data.length) ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: last, column: cols.length } };
      if (sumCols.length) {
        const tr = ws.getRow(last + 1);
        cols.forEach((c, i) => {
          const x = tr.getCell(i + 1); const L = ws.getColumn(i + 1).letter;
          if (i === 0) x.value = '합계';
          else if (sumCols.includes(c.k)) { x.value = data.length ? { formula: `SUBTOTAL(9,${L}5:${L}${last})`, result: data.reduce((a, d) => a + (Number(d[c.k]) || 0), 0) } : 0; x.numFmt = c.num ? '#,##0' : MON; x.alignment = { horizontal: 'right' }; }
          x.font = { ...FONT, bold: true }; x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } }; x.border = { top: { style: 'medium', color: { argb: NAVY } }, bottom: LINE, left: LINE, right: LINE };
        });
      }
      return ws;
    };
    // ① 정산 요약
    const ws = wb.addWorksheet('정산 요약', { pageSetup: { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 } });
    ws.columns = [{ width: 38 }, { width: 22 }, { width: 18 }];
    ws.mergeCells('A1:C1'); ws.getCell('A1').value = `네이버 커넥트 정산 내역서 — ${ml}`; ws.getCell('A1').font = { ...FONT, size: 15, bold: true, color: { argb: NAVY } };
    [['대리점', `${nm} (${code})`], ['정산 기준', ml + ' 실적'], ['내려받은 날', todayStr().replace(/-/g, '.')]].forEach(([k, v], i) => {
      const row = ws.getRow(3 + i); row.getCell(1).value = k; row.getCell(1).font = { ...FONT, bold: true, color: { argb: 'FF6B7280' } }; ws.mergeCells(3 + i, 2, 3 + i, 3); row.getCell(2).value = v; row.getCell(2).font = FONT;
    });
    const H = ws.getRow(7); ['항목', '대상', '금액 (원)'].forEach((h, i) => { const x = H.getCell(i + 1); x.value = h; x.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } }; x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; x.alignment = { horizontal: 'center' }; x.border = { top: LINE, bottom: LINE, left: LINE, right: LINE }; });
    const SR = nsSumRows(r), tail = [['최종 금액 (공급가액)', '', r.final, 'tot'], ['부가세', '10%', nsVat(r), ''], ['최종 받으신 금액 (부가세 포함)', '', nsTot(r), 'main']];
    [...SR.map((x) => [...x, '']), ...tail].forEach(([a, b, c, cls], i) => {
      const row = ws.getRow(8 + i); [a, b, c].forEach((v, j) => { const x = row.getCell(j + 1); x.value = v; x.font = { ...FONT, bold: !!cls, size: cls === 'main' ? 12 : 10, color: { argb: cls === 'main' ? NAVY : 'FF111827' } }; x.border = { top: cls ? { style: 'medium', color: { argb: NAVY } } : LINE, bottom: LINE, left: LINE, right: LINE }; if (j === 2) { x.numFmt = MON; x.alignment = { horizontal: 'right' }; } if (cls) x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BLUE } }; });
    });
    const nr = 8 + SR.length + tail.length + 1;
    ws.mergeCells(nr, 1, nr, 3); ws.getCell(nr, 1).value = '※ 이미 지급된 내역입니다. 금액은 공급가액 기준이며, 부가세는 별도로 표시했습니다.'; ws.getCell(nr, 1).font = { ...FONT, color: { argb: 'FF6B7280' } };
    if (!nsDed(r)) { ws.mergeCells(nr + 1, 1, nr + 1, 3); ws.getCell(nr + 1, 1).value = '※ ' + NS_DED_WAIT; ws.getCell(nr + 1, 1).font = { ...FONT, bold: true, color: { argb: 'FFB45309' } }; ws.getCell(nr + 1, 1).alignment = { wrapText: true }; ws.getRow(nr + 1).height = 30; }
    if (nsDed(r)) { ws.mergeCells(nr + 1, 1, nr + 1, 3); ws.getCell(nr + 1, 1).value = '※ 설치수수료·장비값 정산: 장비 1대마다 설치수수료에서 장비값(30.5만 원)을 상계한 실제 지급·차감 금액입니다 (선결제 장비는 상계 없음).'; ws.getCell(nr + 1, 1).font = { ...FONT, color: { argb: 'FF6B7280' } }; ws.getCell(nr + 1, 1).alignment = { wrapText: true }; ws.getRow(nr + 1).height = 30; }
    // ② 가맹점별 합계
    if (kinds.length > 1) table('가맹점별 합계', [{ k: 'm', h: '가맹점명', w: 30 }, { k: 'b', h: '사업자번호', w: 14, center: true }, { k: 'f', h: '첫 결제일', w: 12, center: true },
      ...kinds.map(([k, l]) => ({ k, h: l, w: 15, money: true })), { k: 't', h: '합계', w: 15, money: true }, { k: 'n', h: '비고', w: 40 }],
      merged.map((x) => ({ m: x.m, b: bizF(x.b), f: dF(x.f), ...Object.fromEntries(kinds.map(([k]) => [k, x.v[k] || 0])), t: x.t, n: x.notes.join(' · ') })), { sumCols: [...kinds.map(([k]) => k), 't'], note: `가맹점 ${merged.length.toLocaleString('ko-KR')}곳 · 사업자번호 기준으로 항목을 합친 금액, 공급가액 원` });
    // ③ 항목별 상세
    for (const [k, l] of kinds) {
      const L = all.filter((d) => d.k === k);
      if (k === 'ded') table(l, [{ k: 'm', h: '가맹점명', w: 30 }, { k: 'b', h: '사업자번호', w: 14, center: true }, { k: 'f', h: '첫 결제일', w: 12, center: true }, { k: 'd', h: '단말기 번호', w: 20 },
        { k: 'p', h: '결제 방식', w: 10, center: true }, { k: 'i', h: '설치 여부', w: 10, center: true }, { k: 'a', h: '지급·차감 금액', w: 16, money: true }, { k: 'n', h: '사유·비고', w: 34 }],
        L.map((d) => ({ m: d.m, b: bizF(d.b), f: dF(d.f), d: d.d, p: d.p ? `${d.p}결제` : '', i: d.i, a: d.a, n: d.nn })), { sumCols: ['a'], note: `${L.length.toLocaleString('ko-KR')}대 · 설치수수료(27만/25만) − 장비값(30.5만) 상계 후 금액, 공급가액 원 · 미설치는 장비값 전액 차감` });
      else if (k === 'maint') table(l, [{ k: 'm', h: '가맹점명', w: 30 }, { k: 'b', h: '사업자번호', w: 14, center: true }, { k: 'pc', h: '결제 건수', w: 12, num: true }, { k: 'pa', h: '결제 금액', w: 16, money: true }, { k: 'a', h: '유지보수료', w: 14, money: true }],
        L.map((d) => ({ m: d.m, b: bizF(d.b), pc: d.pc || 0, pa: d.pa || 0, a: d.a })), { sumCols: ['pc', 'pa', 'a'] });
      else table(l, [{ k: 'l', h: '구분', w: 22 }, { k: 'm', h: '가맹점명', w: 30 }, { k: 'b', h: '사업자번호', w: 14, center: true }, { k: 'f', h: '첫 결제일', w: 12, center: true }, { k: 'd', h: '단말기 번호', w: 20 }, { k: 'a', h: '금액', w: 14, money: true }, { k: 'n', h: '비고', w: 30 }],
        L.map((d) => ({ l: d.l, m: d.m, b: bizF(d.b), f: dF(d.f), d: d.d, a: d.a, n: d.n })), { sumCols: ['a'] });
    }
    const buf = await wb.xlsx.writeBuffer();
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = `네이버커넥트정산_${nm.replace(/[\\/:*?"<>|]/g, '')}_${r.month}.xlsx`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { fail(e); } finally { btn.disabled = false; btn.textContent = t0; }
}

// 한 대리점의 네이버 정산 (대리점 대표자 화면 · 본사 대리점 상세 공용)
async function naverAgencyView(el, code, { admin = false } = {}) {
  el.innerHTML = '<div class="card empty">불러오는 중…</div>';
  const { data: rows, error } = await sb.from('naver_settle').select('*').eq('agency_code', code).order('month', { ascending: false });
  (rows || []).forEach(nsFix);
  if (error) { el.innerHTML = `<div class="card empty">${/does not exist|relation/.test(error.message) ? '네이버 정산을 쓰려면 데이터베이스 변경(v30_naver_settle.sql)을 먼저 적용해야 합니다.' : '네이버 정산을 불러오지 못했습니다.'}</div>`; return; }
  if (!rows.length) { el.innerHTML = `<div class="card empty">${admin ? '이 대리점의 네이버 정산 자료가 없습니다.' : '아직 공개된 네이버 커넥트 정산이 없습니다.'}</div>`; return; }
  const key = `nsM_${code}`; if (!rows.some((r) => r.month === st[key])) st[key] = rows[0].month;
  const r = rows.find((x) => x.month === st[key]), idx = rows.indexOf(r), prev = rows[idx + 1];
  const ml = (m) => `${m.slice(0, 4)}년 ${Number(m.slice(5))}월`;
  const trend = [...rows].slice(0, 12).reverse(), mx = Math.max(1, ...trend.map((x) => Math.abs(x.final)));
  el.innerHTML = `<div class="ns-bar"><div class="ns-who">${admin ? `<b>${esc(r.name || agencyName(code))}</b><span>${esc(code)}</span>${r.mgr ? `<span>담당 ${esc(r.mgr)}</span>` : ''}` : `<b>${esc(ml(r.month))} 정산</b>`}</div>
      <div class="ns-mnav"><button type="button" class="ns-arrow" data-nsgo="1" ${rows[idx + 1] ? '' : 'disabled'} aria-label="이전 달">‹</button>
      <select id="nsMonth" class="ns-msel">${rows.map((x) => `<option value="${x.month}" ${x.month === r.month ? 'selected' : ''}>${ml(x.month)}</option>`).join('')}</select>
      <button type="button" class="ns-arrow" data-nsgo="-1" ${idx > 0 ? '' : 'disabled'} aria-label="다음 달">›</button>
      <button type="button" class="btn small ns-xls" id="nsXlsTop" disabled>엑셀 내려받기</button>${rows.some(nsDed) ? '<button type="button" class="btn small ns-xls" id="nsDedXls" title="이 대리점의 지급차감 내역 전체(모든 지급일)">지급차감 전체 내역</button>' : ''}</div></div>
    <div class="ns-cards">
      <div class="ns-card main"><span>최종 받으신 금액 (부가세 포함)</span><b>${nW(nsTot(r))}원</b><small>공급가액 ${nW(r.final)} + 부가세 ${nW(nsVat(r))}</small></div>
      ${nsDed(r) ? `<div class="ns-card"><span>인센티브·유지보수료</span><b>${nW(r.pay)}원</b><small>네이버 지급 (공급가액)</small></div>
      <div class="ns-card"><span>설치수수료·장비값 정산</span><b class="${nsInst(r) < 0 ? 'minus' : ''}">${nSign(nsInst(r))}원</b><small>Npay 단독 ${nW(r.ded_n)}대 ${nSign(r.ded)}${r.inst_rest ? ` · 결합 세트 등 ${nSign(r.inst_rest)}` : ''}</small></div>`
      : `<div class="ns-card"><span>인센티브·유지보수료</span><b>${nW(r.pay)}원</b><small>네이버 지급 (공급가액)</small></div>
      <div class="ns-card wait"><span>설치수수료·장비값 정산</span><b>월말 반영 예정</b><small>${r.inst_units ? `이번 달 설치 ${nW(r.inst_units)}대 · ` : ''}지급차감 확정 후 반영</small></div>`}
    </div>
    ${nsDed(r) ? '' : `<div class="ns-wait-note">${NS_DED_WAIT}</div>`}
    <p class="ns-prev">이미 지급된 내역입니다.${prev ? ` 전월(${ml(prev.month)}) ${nW(prev.final)}원 대비 <b class="${r.final >= prev.final ? 'up' : 'down'}">${nSign(r.final - prev.final)}원</b> (공급가액)` : ''}</p>
    <section class="card ns-sec"><div class="ns-sh"><h3>항목별 내역</h3><span class="ns-pill">${esc(ml(r.month))}</span></div>
      <table class="tbl ns-tbl"><thead><tr><th>항목</th><th>대상</th><th class="num">금액(공급가액)</th></tr></thead><tbody>
      ${(r.items || []).filter((i) => i.amt).map((i) => `<tr><td>${esc(i.label)}</td><td class="muted">${i.round ? `${i.round}차` : i.cnt ? `${nW(i.cnt)}곳` : ''}</td><td class="num">${nW(i.amt)}</td></tr>`).join('')}
      ${nsDed(r) ? `${r.ded_n || r.ded ? `<tr data-dedrow class="${r.ded < 0 ? 'minus' : ''}"><td>설치수수료·장비값 정산 (Npay 단독)</td><td class="muted">${nW(r.ded_n)}대</td><td class="num">${nSign(r.ded)}</td></tr>` : ''}
      ${r.inst_rest ? `<tr><td>설치수수료 (결합 세트 등)</td><td class="muted">장비값은 구매 때 선납</td><td class="num">${nW(r.inst_rest)}</td></tr>` : ''}`
      : r.inst_fee || r.inst_units ? `<tr class="ns-wait"><td>설치수수료·장비값 정산</td><td class="muted">설치 ${nW(r.inst_units)}대</td><td class="num">월말 반영 예정</td></tr>` : ''}
      ${r.adj ? `<tr><td>본사 조정</td><td class="muted">${esc(r.adj_note || '')}</td><td class="num">${nSign(r.adj)}</td></tr>` : ''}
      <tr class="tot"><td>최종 (공급가액)</td><td></td><td class="num">${nW(r.final)}</td></tr>
      <tr><td>부가세</td><td class="muted">10%</td><td class="num">${nW(nsVat(r))}</td></tr>
      <tr class="tot"><td>최종 (부가세 포함)</td><td></td><td class="num">${nW(nsTot(r))}</td></tr></tbody></table></section>
    ${trend.length > 1 ? `<section class="card ns-sec"><div class="ns-sh"><h3>월별 최종 금액</h3><span class="muted small">공급가액</span></div><div class="ns-bars">${trend.map((x) => `<div class="${x.month === r.month ? 'on' : ''}" title="${ml(x.month)} ${nW(x.final)}원"><i style="height:${Math.max(2, Math.round(Math.abs(x.final) / mx * 80))}px" class="${x.final < 0 ? 'neg' : ''}"></i><small>${Number(x.month.slice(5))}월</small></div>`).join('')}</div></section>` : ''}
    <section class="card ns-sec" id="nsDet"><h3>가맹점 상세</h3><div class="muted small">불러오는 중…</div></section>`;
  el.querySelector('#nsMonth').onchange = (e) => { st[key] = e.target.value; render(); };
  const dx = el.querySelector('#nsDedXls');
  if (dx) dx.onclick = async () => {   // 지급차감 원본 파일에서 이 대리점 줄만 뽑아 둔 엑셀 (지급차감 엑셀 반영 때 생성, 12/21)
    const t0 = dx.textContent; dx.disabled = true; dx.textContent = '받는 중…';
    try {
      const res = await fetch(await signedUrl(`${code}/settle/naver-ded.xlsx`));
      if (!res.ok) throw new Error('아직 지급차감 내역 파일이 없습니다.');
      const a = document.createElement('a'); a.href = URL.createObjectURL(await res.blob());
      a.download = `네이버_지급차감내역_${(r.name || agencyName(code) || code).replace(/[\\/:*?"<>|]/g, '')}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch { toast('아직 지급차감 내역 파일이 없습니다. 본사에 문의해 주세요.'); }
    dx.disabled = false; dx.textContent = t0;
  };
  el.querySelectorAll('[data-nsgo]').forEach((b) => b.onclick = () => { const t = rows[idx + Number(b.dataset.nsgo)]; if (t) { st[key] = t.month; render(); } });
  const { data: det } = await sb.from('naver_settle_detail').select('rows').eq('month', r.month).eq('agency_code', code).maybeSingle();
  let all = det?.rows || [];
  if (!nsDed(r)) all = all.filter((d) => d.k !== 'install');   // 지급차감 확정 전: 설치 건은 월말에 실제 금액으로
  const box = el.querySelector('#nsDet');
  // 지급차감 반영 달: 설치수수료는 네이버 금액 대신 실제 지급차감 금액(장비 1대씩)만 보여 줌
  if (nsDed(r)) {
    const { data: dd } = await sb.from('naver_settle_ded').select('rows').eq('month', r.month).eq('agency_code', code).maybeSingle();
    // 지난 정산 과다 차감분을 이번에 돌려준 금액(소급)은 항목별 내역에 따로 한 줄 (12/23)
    const rt = nsRetro(dd?.rows), dr = el.querySelector('[data-dedrow]');
    if (rt && dr) {
      const c = dr.children; c[1].textContent = `${nW(r.ded_n - rt.n)}대`; c[2].textContent = nSign(r.ded - rt.a); dr.className = r.ded - rt.a < 0 ? 'minus' : '';
      dr.insertAdjacentHTML('afterend', `<tr><td>${esc(rt.label)}</td><td class="muted">${nW(rt.n)}대</td><td class="num">${nSign(rt.a)}</td></tr>`);
    }
    const st2 = (x) => [x.p ? `${x.p}결제` : '', x.i, x.n].filter(Boolean).join(' · ');
    all = [...(dd?.rows || []).map((x) => ({ k: 'ded', l: '설치·장비 정산', m: x.m, b: x.b, f: x.f, d: x.d, a: x.a, n: st2(x), p: x.p, i: x.i, nn: x.n, sd: x.sd })),
      ...all.filter((d) => d.k !== 'install')];   // 결합 세트는 구매 때 장비값 선결제로 설치수수료를 미리 받은 것 → 따로 지급 없음 (v36)
  }
  const kinds = NS_KINDS.filter(([k]) => all.some((d) => d.k === k)).map(([k, l]) => [k, k === 'install' && nsDed(r) ? '설치수수료(결합 세트 등)' : l]);
  const KL = Object.fromEntries(kinds);
  // 전체: 사업자번호(없으면 가맹점명) 기준으로 항목을 한 줄에 합침
  const merged = (() => {
    const g = new Map();
    for (const d of all) {
      const key = (d.b || '').replace(/\D/g, '') || d.m; let x = g.get(key);
      if (!x) g.set(key, x = { m: d.m, b: d.b, f: d.f, v: {}, n: 0, notes: [], t: 0 });
      if (d.f && (!x.f || d.f < x.f)) x.f = d.f;
      x.v[d.k] = (x.v[d.k] || 0) + d.a; x.t += d.a;
      if (d.k === 'install' && (d.a === 270000 || d.a === 250000)) x.n++;
      const nt = d.k === 'ded' ? d.nn : d.n; if (nt) x.notes.push(nt);
    }
    return [...g.values()].sort((a, b) => b.t - a.t);
  })();
  const tabs = kinds.length > 1 ? [['all', '전체'], ...kinds] : kinds;
  let kind = tabs.some(([k]) => k === st.nsKind) ? st.nsKind : tabs[0]?.[0], q = '', limit = 200;
  const bizF = (b) => { const d = String(b || '').replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : esc(b || ''); };
  const dateF = (f) => (f ? String(f).replace(/-/g, '.') : '');
  const amt = (v) => (v ? nW(v) : '<span class="ns-dash">–</span>');
  const hit = (s) => { if (!q) return true; const n = q.replace(/[\s-]/g, ''); return String(s).replace(/[\s-]/g, '').includes(n); };
  const draw = (partial) => {
    const isAll = kind === 'all';
    const list = isAll ? merged.filter((x) => hit(`${x.m}${x.b}`)) : all.filter((d) => d.k === kind && hit(`${d.m}${d.b}${d.d}`));
    const sum = list.reduce((a, d) => a + (isAll ? d.t : d.a), 0);
    const multiSp = new Set(all.filter((x) => x.k === 'special').map((x) => x.l)).size > 1;
    const head = isAll
      ? `<colgroup><col class="c-name"><col class="c-biz"><col class="c-date">${kinds.map(() => '<col class="c-amt">').join('')}<col class="c-amt"></colgroup>
         <thead><tr><th>가맹점</th><th>사업자번호</th><th>첫 결제일</th>${kinds.map(([, l]) => `<th class="num">${l}</th>`).join('')}<th class="num">합계</th></tr></thead>`
      : kind === 'maint'
        ? `<colgroup><col class="c-name"><col class="c-biz"><col class="c-amt"><col class="c-amt"><col class="c-amt"></colgroup>
           <thead><tr><th>가맹점</th><th>사업자번호</th><th class="num">결제 건수</th><th class="num">결제 금액</th><th class="num">유지보수료</th></tr></thead>`
        : `<colgroup><col class="c-name"><col class="c-biz"><col class="c-date"><col class="c-dev"><col class="c-amt"></colgroup>
           <thead><tr><th>가맹점</th><th>사업자번호</th><th>첫 결제일</th><th>단말기</th><th class="num">${KL[kind]}</th></tr></thead>`;
    // 폰: 한 줄 요약(사업자번호·첫 결제)과 항목별 금액을 별도 칸으로 — 줄 배치가 들쭉날쭉하지 않게 (12/10)
    const mm = (...xs) => `<td class="mmeta">${xs.filter(Boolean).join(' · ')}</td>`;
    const mk = (d) => { const ks = kinds.filter(([k]) => d.v[k]); return ks.length ? `<td class="mkv">${ks.map(([k, l]) => `<span>${esc(l)} <b>${nW(d.v[k])}</b></span>`).join('')}</td>` : ''; };
    const row = (d) => isAll
      ? `<tr><td class="nm" title="${esc(d.m)}">${esc(d.m)}${d.n > 1 ? `<small class="ns-sub">설치 ${d.n}대</small>` : ''}${d.notes.length ? `<small class="ns-note">${esc(d.notes.join(' · '))}</small>` : ''}</td><td class="biz">${bizF(d.b)}</td><td class="dt">${dateF(d.f)}</td>${kinds.map(([k, l]) => `<td class="num kv ${d.v[k] ? '' : 'z'}" data-l="${esc(l)}">${amt(d.v[k])}</td>`).join('')}<td class="num tot"><b>${nW(d.t)}</b></td>${mm(bizF(d.b), d.f && `첫 결제 ${dateF(d.f)}`)}${mk(d)}</tr>`
      : kind === 'maint'
        ? `<tr><td class="nm" title="${esc(d.m)}">${esc(d.m)}</td><td class="biz">${bizF(d.b)}</td><td class="num kv" data-l="결제 건수">${nW(d.pc)}</td><td class="num kv" data-l="결제 금액">${nW(d.pa)}</td><td class="num tot"><b>${nW(d.a)}</b></td>${mm(bizF(d.b), `결제 ${nW(d.pc)}건`, `${nW(d.pa)}원`)}</tr>`
        : `<tr class="${d.a < 0 ? 'neg' : ''}"><td class="nm" title="${esc(d.m)}">${esc(d.m)}${multiSp && kind === 'special' ? `<small class="ns-sub">${esc(d.l)}</small>` : ''}${d.n ? `<small class="ns-note">${esc(d.n)}</small>` : ''}</td><td class="biz">${bizF(d.b)}</td><td class="dt">${dateF(d.f)}</td><td class="dev">${esc(d.d)}</td><td class="num tot"><b>${nW(d.a)}</b></td>${mm(bizF(d.b), d.f && `첫 결제 ${dateF(d.f)}`, d.d && esc(d.d))}</tr>`;
    const html = `<div class="ns-sh"><h3>가맹점 상세</h3>${all.length ? '<button type="button" class="btn small" id="nsXls">엑셀 내려받기</button>' : ''}</div>
      ${tabs.length ? `<div class="ns-ktabs">${tabs.map(([k, l]) => `<button type="button" class="${k === kind ? 'on' : ''}" data-nk="${k}">${l}<small>${nW(k === 'all' ? merged.length : all.filter((d) => d.k === k).length)}</small></button>`).join('')}</div>
      <div class="ns-dtool"><input type="search" id="nsQ" class="ns-search" placeholder="가맹점명 · 사업자번호${isAll || kind === 'maint' ? '' : ' · 단말기'}" value="${esc(q)}">
        <span class="ns-dsum">${isAll ? '가맹점' : ''} ${nW(list.length)}${isAll ? '곳' : '건'} · 합계 <b>${nW(sum)}원</b></span></div>
      <div class="ns-dwrap"><table class="tbl ns-dt ${isAll ? 'all' : ''}">${head}<tbody>
        ${list.slice(0, limit).map(row).join('') || `<tr><td colspan="9" class="muted">찾는 가맹점이 없습니다</td></tr>`}
      </tbody></table></div>
      <div class="ns-morebox">${list.length > limit ? `<button type="button" class="ns-more" id="nsMore">더 보기 (${nW(limit)} / ${nW(list.length)})</button>` : ''}</div>` : '<p class="muted small">상세 내역이 없습니다.</p>'}`;
    const more = () => { const m = box.querySelector('#nsMore'); if (m) m.onclick = () => { limit += 500; draw(true); }; };
    if (partial) { swapParts(box, html, ['.ns-dsum', '.ns-dwrap', '.ns-morebox']); more(); return; }
    box.innerHTML = html; more();
    box.querySelectorAll('[data-nk]').forEach((b) => b.onclick = () => { kind = st.nsKind = b.dataset.nk; limit = 200; draw(); });
    liveSearch(box.querySelector('#nsQ'), (e) => { q = e.target.value.trim(); limit = 200; draw(true); });
    const xb = box.querySelector('#nsXls'); if (xb) xb.onclick = () => nsExport(xb, { r, code, all, merged, kinds });
  };
  draw();
  const xt = el.querySelector('#nsXlsTop'); if (xt) { xt.disabled = false; xt.onclick = () => nsExport(xt, { r, code, all, merged, kinds }); }
}

// 본사: 월별 업로드 · 공개 · 대리점 목록
async function naverAdminView(el) {
  const { data: months, error } = await sb.from('naver_settle_months').select('*').order('month', { ascending: false });
  if (error) { el.innerHTML = '<div class="card empty">네이버 정산을 쓰려면 데이터베이스 변경(v30_naver_settle.sql)을 먼저 적용해야 합니다.</div>'; return; }
  if (st.nsAg) { el.innerHTML = '<button type="button" class="ns-back" id="nsBack">‹ 대리점 목록</button><div id="nsAgBox"></div>'; el.querySelector('#nsBack').onclick = () => { st.nsAg = null; render(); }; return naverAgencyView(el.querySelector('#nsAgBox'), st.nsAg, { admin: true }); }
  if (!months.some((m) => m.month === st.nsMon)) st.nsMon = months[0]?.month;
  const M = months.find((m) => m.month === st.nsMon);
  let rows = [];
  if (M) { const r = await sb.from('naver_settle').select('month,agency_code,name,team,mgr,pay,pay_vat,inst_units,inst_other,inst_fee,equip,adj,adj_note,final,ded,ded_n,inst_rest').eq('month', M.month).order('agency_code'); rows = (r.data || []).map(nsFix); }
  const q = (st.nsQ || '').trim(), portal = new Set(agencies.map((a) => String(a.code)));
  const mine = st.nsMine && isSuper() ? new Set(agencies.filter((a) => !a.manager_id || a.manager_id === me.id).map((a) => String(a.code))) : null;
  const list = rows.filter((r) => (!q || `${r.agency_code}${r.name}${r.mgr}`.includes(q)) && (!mine || mine.has(r.agency_code))).sort((a, b) => b.final - a.final);
  const T = (k) => list.reduce((a, r) => a + (r[k] || 0), 0);
  const TI = list.reduce((a, r) => a + nsInst(r), 0);
  el.innerHTML = `${isSuper() ? `<section class="card sd-up ns-up"><h3>정산 엑셀 올리기</h3>
      <div class="ns-ups"><label class="sd-drop" id="nsDrop"><input type="file" id="nsFile" accept=".xlsx,.xls" hidden><b>① 네이버 정산 엑셀 (매달)</b><span>네이버에서 받은 전체 대리점 파일 · '집계'·가맹점 상세 시트를 대리점별로 나눕니다</span></label>
      <label class="sd-drop" id="nsDedDrop"><input type="file" id="nsDedFile" accept=".xlsx,.xls" hidden><b>② 설치수수료 지급차감 엑셀</b><span>'Npay connect 설치수수료 정산 … 지급차감분' 최신본 · 파일 이름 날짜(예: _20261224_)까지의 지급분을 달마다 반영 (그 뒤 예정분 제외) · 대리점별 '지급차감 전체 내역' 엑셀도 함께 만듦</span></label></div>
      <p class="muted small">올린 뒤 <b>공개</b>를 눌러야 대리점(대표자)에게 보입니다.</p>
      <div id="nsPrev"></div></section>` : ''}
    ${months.length ? `<div class="ns-bar ns-mbar"><div class="ns-mleft"><select id="nsMon" class="ns-msel">${months.map((m) => `<option value="${m.month}" ${m.month === M.month ? 'selected' : ''}>${m.month.replace('-', '년 ')}월${m.published ? '' : ' (비공개)'}</option>`).join('')}</select>
        <span class="ns-badge ${M.published ? 'on' : ''}">${M.published ? `공개 중 · ${ago(M.published_at)}` : '비공개 · 대리점에 안 보임'}</span>
        ${isSuper() ? `<button type="button" class="btn small ${M.published ? '' : 'primary'}" id="nsPub">${M.published ? '공개 취소' : '대리점에 공개'}</button>` : ''}</div>
      <div class="ns-mright">${isSuper() ? `<label class="ns-chk"><input type="checkbox" id="nsMine" ${st.nsMine ? 'checked' : ''}> 내 담당만</label>` : ''}<input type="search" id="nsQ" class="ns-search" placeholder="대리점·코드·담당자" value="${esc(q)}"></div></div>
      <div class="ns-stats"><div><span>대리점</span><b>${list.length}곳</b><small>${esc(M.period)}</small></div>
        <div><span>인센티브·유지보수료</span><b>${nW(T('pay'))}</b><small>네이버 지급 · 공급가액</small></div>
        <div><span>설치수수료·장비값</span><b class="${TI < 0 ? 'minus' : ''}">${nSign(TI + T('adj'))}</b><small>${M.ded_date ? `지급차감 ${esc(M.ded_date.slice(2).replace(/-/g, '.'))} 정산분 반영` : '월말 반영 예정 (지급차감 파일 미반영 · 최종에서 제외)'}${T('adj') ? ` · 조정 ${nSign(T('adj'))}` : ''}</small></div>
        <div class="main"><span>최종 (부가세 포함)</span><b>${nW(list.reduce((a, r) => a + nsTot(r), 0))}</b><small>공급가액 ${nW(T('final'))}</small></div></div>
      <section class="card ns-list"><table class="tbl"><thead><tr><th>대리점</th><th>담당</th><th class="num">인센티브·유지보수</th><th class="num">대수</th><th class="num">설치수수료·장비값</th><th class="num">조정</th><th class="num">최종</th><th class="num">부가세 포함</th></tr></thead><tbody>
      ${list.map((r) => `<tr data-nsag="${esc(r.agency_code)}"><td>${portal.has(r.agency_code) ? '<b class="ns-portal">●</b> ' : ''}${esc(r.name)} <small class="muted">${esc(r.agency_code)}</small></td><td class="muted">${esc(r.mgr)}</td><td class="num">${nW(r.pay)}</td><td class="num">${nW(nsDed(r) ? r.ded_n : r.inst_units)}</td><td class="num">${nsDed(r) ? nSign(nsInst(r)) : '<span class="muted">월말 반영</span>'}</td>
        <td class="num">${isSuper() ? `<button type="button" class="link" data-nsadj="${esc(r.agency_code)}" title="${esc(r.adj_note)}">${r.adj ? nSign(r.adj) : '＋'}</button>` : r.adj ? nSign(r.adj) : ''}</td><td class="num"><b class="${r.final < 0 ? 'down' : ''}">${nW(r.final)}</b></td><td class="num">${nW(nsTot(r))}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">해당 대리점이 없습니다</td></tr>'}
      </tbody></table></section>
      <p class="ns-foot"><b class="ns-portal">●</b> 포털 가입 대리점 · 줄을 누르면 대리점 화면 그대로 보입니다${isSuper() ? ' · <button type="button" class="link danger" id="nsDel">이 달 삭제</button>' : ''}</p>` : '<div class="card empty">아직 올린 네이버 정산이 없습니다.</div>'}`;
  const sel = el.querySelector('#nsMon'); if (sel) sel.onchange = () => { st.nsMon = sel.value; render(); };
  // 검색: 다시 그리지 않고 줄만 숨김 (한글 입력 중에도 바로 걸러짐)
  const qi = el.querySelector('#nsQ'); if (qi) liveSearch(qi, () => {
    st.nsQ = qi.value; const k = qi.value.replace(/\s/g, '').toLowerCase();
    el.querySelectorAll('[data-nsag]').forEach((tr) => { tr.hidden = !!k && !tr.textContent.replace(/\s/g, '').toLowerCase().includes(k); });
  });
  const mi = el.querySelector('#nsMine'); if (mi) mi.onchange = () => { st.nsMine = mi.checked; render(); };
  el.querySelectorAll('[data-nsag]').forEach((tr) => tr.onclick = (e) => { if (e.target.closest('[data-nsadj]')) return; st.nsAg = tr.dataset.nsag; st[`nsM_${st.nsAg}`] = M.month; render(); });
  el.querySelectorAll('[data-nsadj]').forEach((b) => b.onclick = () => {
    const r = rows.find((x) => x.agency_code === b.dataset.nsadj);
    modal(`본사 조정: ${r.name} (${r.agency_code}) ${M.month}`, `<p class="hint">장비값 할인 등 엑셀에 없는 금액을 더하거나 뺍니다. <b>+는 대리점이 더 받는 금액</b>입니다. 예: 장비 2만원 할인 3대 → 60000</p>
      <label class="field">조정 금액(원, 공급가액)<input name="adj" type="number" step="1" value="${r.adj || 0}"></label>
      <label class="field">사유 (대리점에 보임)<input name="note" value="${esc(r.adj_note || '')}" placeholder="장비 2만원 할인 3대"></label>`, async (v) => {
      const { error: e } = await sb.from('naver_settle').update({ adj: Math.round(Number(v.adj) || 0), adj_note: String(v.note || '').trim() }).eq('month', M.month).eq('agency_code', r.agency_code);
      if (e) throw e; toast('조정을 저장했습니다.'); render();
    });
  });
  const pub = el.querySelector('#nsPub'); if (pub) pub.onclick = async () => {
    if (!confirm(M.published ? `${M.month} 네이버 정산을 대리점에서 숨길까요?` : `${M.month} 네이버 정산을 대리점(대표자)에게 공개할까요?\n각 대리점은 자기 코드 내역만 봅니다.`)) return;
    const { error: e } = await sb.from('naver_settle_months').update({ published: !M.published, published_at: M.published ? null : new Date().toISOString() }).eq('month', M.month);
    if (e) return fail(e); toast(M.published ? '공개를 취소했습니다.' : '대리점에 공개했습니다.'); render();
  };
  const del = el.querySelector('#nsDel'); if (del) del.onclick = async () => {
    if (!confirm(`${M.month} 네이버 정산을 통째로 삭제할까요? (조정 금액 포함)`)) return;
    const { error: e } = await sb.from('naver_settle_months').delete().eq('month', M.month); if (e) return fail(e); toast('삭제했습니다.'); st.nsMon = null; render();
  };
  const inp = el.querySelector('#nsFile'), drop = el.querySelector('#nsDrop');
  if (!inp) return;
  // ② 지급차감 엑셀: 확정분만 실적월(지급일 두 달 전)에 붙임
  const dInp = el.querySelector('#nsDedFile'), dDrop = el.querySelector('#nsDedDrop');
  const takeDed = async (file) => {
    const pv = el.querySelector('#nsPrev'); pv.innerHTML = '<p class="muted">지급차감 엑셀 읽는 중… (20MB 파일은 30초 정도 걸립니다)</p>';
    try {
      const [X, { parseNaverDed, saveNaverDed, dedCutoff, splitNaverDed, uploadDedSplit }] = await Promise.all([loadXLSX(), import('./naver-ded.js?v=a744490')]);
      const buf = await file.arrayBuffer();
      const P = parseNaverDed(X, buf, dedCutoff(file.name, todayStr()));   // 파일 이름 날짜(…_20261224_…)까지는 확정으로 봄
      const has = new Set(months.map((m) => m.month)), dF = (d) => d.slice(2).replace(/-/g, '.');
      pv.innerHTML = `<div class="ns-pv"><b>지급차감 파일</b> · 장비 ${nW(P.devs.size)}대 · 시트 ${P.sheets.map((x) => `${esc(x.name)} ${nW(x.rows)}건`).join(' · ')}
        <table class="tbl ns-pvt"><thead><tr><th>지급일</th><th>실적월</th><th class="num">대리점</th><th class="num">대수</th><th class="num">금액(공급가액)</th><th>반영</th></tr></thead><tbody>
        ${P.months.map((M) => `<tr><td>${dF(M.pay_date)}</td><td>${M.month}</td><td class="num">${nW(M.agencies.length)}</td><td class="num">${nW(M.rows)}</td><td class="num">${nSign(M.amt)}</td><td>${has.has(M.month) ? '<b class="up">반영</b>' : '<span class="muted">네이버 정산 없음 → 건너뜀</span>'}</td></tr>`).join('')}
        ${P.skipped.map((x) => `<tr class="muted"><td>${dF(x.pay_date)}</td><td>-</td><td></td><td class="num">${nW(x.rows)}</td><td class="num">${nSign(x.amt)}</td><td>${esc(x.why)} → 제외</td></tr>`).join('')}
        </tbody></table>
        ${P.check ? (P.check.diffs.length ? `<p class="hl">⚠ 원본 '대리점' 시트와 다른 곳 ${P.check.diffs.length}곳 (${dF(P.check.pay_date)} 정산분, 전체 ${P.check.n}곳) — 확인한 뒤 반영하세요</p><table class="tbl ns-pvt"><thead><tr><th>대리점</th><th class="num">대리점 시트</th><th class="num">장비별 합계</th><th class="num">차이</th></tr></thead><tbody>${P.check.diffs.slice(0, 30).map((d) => `<tr><td>${esc(d.code)} ${esc(d.name)}</td><td class="num">${nSign(d.sheet)}</td><td class="num">${nSign(d.sum)}</td><td class="num">${nSign(d.sheet - d.sum)}</td></tr>`).join('')}</tbody></table>`
          : `<p class="up">✔ 원본 '대리점' 시트와 ${P.check.n}곳 모두 일치 (${dF(P.check.pay_date)} 정산분)</p>`) : '<p class="hl">⚠ \'대리점\' 시트가 없어 금액을 대조하지 못했습니다. 확인한 뒤 반영하세요.</p>'}
        <p class="muted small">반영하는 달은 '설치수수료 − 대수×30.5만' 대신 이 파일의 실제 금액을 씁니다. 결합 세트는 구매 때 장비값을 선결제해 설치수수료를 미리 받은 것으로 보고 따로 더하지 않습니다. 공개 상태는 바뀌지 않습니다.</p>
        <button type="button" class="btn primary" id="nsDedSave">${P.check && !P.check.diffs.length ? '반영하기' : '차이를 확인했고, 반영하기'}</button></div>`;
      pv.querySelector('#nsDedSave').onclick = async (e) => {
        const btn = e.target; btn.disabled = true;
        try {
          const log = await saveNaverDed(sb, P, { file: file.name, onStep: (t) => { btn.textContent = t; } });
          // 대리점별 '지급차감 전체 내역' 엑셀 (자기 대리점 줄만, 파일 안의 모든 지급일) → <코드>/settle/naver-ded.xlsx
          btn.textContent = '대리점별 엑셀 만드는 중…';
          const up = await uploadDedSplit(sb, splitNaverDed(X, buf), { onStep: (t) => { btn.textContent = t; } });
          toast(`지급차감 반영 완료 — ${log.filter((x) => x.applied).map((x) => x.month).join(', ')} · 대리점별 엑셀 ${up.ok}곳${up.bad.length ? ` (실패 ${up.bad.length})` : ''}`);
          if (up.bad.length) console.warn(up.bad); render();
        } catch (er) { fail(er); btn.disabled = false; btn.textContent = '다시 반영'; }
      };
    } catch (er) { pv.innerHTML = `<p class="hl">엑셀을 읽지 못했습니다: ${esc(er.message || er)}</p>`; }
  };
  dInp.onchange = () => { if (dInp.files[0]) takeDed(dInp.files[0]); dInp.value = ''; };
  dDrop.ondragover = (e) => { e.preventDefault(); dDrop.classList.add('over'); };
  dDrop.ondragleave = () => dDrop.classList.remove('over');
  dDrop.ondrop = (e) => { e.preventDefault(); dDrop.classList.remove('over'); if (e.dataTransfer.files[0]) takeDed(e.dataTransfer.files[0]); };
  const take = async (file) => {
    const pv = el.querySelector('#nsPrev'); pv.innerHTML = '<p class="muted">엑셀 읽는 중… (큰 파일은 10초 정도 걸립니다)</p>';
    try {
      const [X, { parseNaverSettle }] = await Promise.all([loadXLSX(), import('./naver-settle.js?v=a744490')]);
      const P = parseNaverSettle(X, await file.arrayBuffer()), A = Object.values(P.agencies);
      const S = (k) => A.reduce((a, x) => a + (x[k] || 0), 0), old = months.find((m) => m.month === P.month);
      pv.innerHTML = `<div class="ns-pv"><b>${P.month}</b> (${esc(P.period)}) · 대리점 ${A.length}곳 · 가맹점 상세 ${nW(P.detail.length)}건
        <div class="muted small">지급 ${nW(S('pay'))} · 설치 ${nW(S('inst_units'))}대 · 설치수수료 ${nW(S('inst_fee'))} · 장비값 −${nW(S('equip'))} → <b>최종 ${nW(S('final'))}원</b></div>
        <div class="muted small">시트: ${P.sheets.map((s) => `${esc(s.name)} ${s.kind ? nW(s.rows) + '건' : '(집계에 포함)'}`).join(' · ')}</div>
        ${old ? `<p class="hl small">⚠ ${P.month}은 이미 있습니다${old.published ? ' (공개 중)' : ''}. 저장하면 새 파일로 바뀌고 <b>비공개</b>로 돌아갑니다. 본사 조정 금액은 그대로 둡니다.</p>` : ''}
        <button type="button" class="btn primary" id="nsSave">저장 (비공개)</button></div>`;
      pv.querySelector('#nsSave').onclick = async (e) => {
        const btn = e.target; btn.disabled = true;
        try {
          const { data: keep } = old ? await sb.from('naver_settle').select('agency_code,adj,adj_note').eq('month', P.month) : { data: [] };
          const adj = new Map((keep || []).map((k) => [k.agency_code, k]));
          if (old) { const d = await sb.from('naver_settle_months').delete().eq('month', P.month); if (d.error) throw d.error; }
          const m = await sb.from('naver_settle_months').insert({ month: P.month, period: P.period, file_name: file.name, published: false, sheets: P.sheets, uploaded_by: me.contact_name || me.email }); if (m.error) throw m.error;
          const recs = A.map((a) => ({ month: P.month, agency_code: a.code, name: a.name, team: a.team, mgr: a.mgr, items: a.items, pay: Math.round(a.pay), pay_vat: Math.round(a.pay_vat || 0), inst_units: a.inst_units, inst_other: a.inst_other, inst_fee: Math.round(a.inst_fee), equip: a.equip, adj: adj.get(a.code)?.adj || 0, adj_note: adj.get(a.code)?.adj_note || '' }));
          for (let i = 0; i < recs.length; i += 300) { btn.textContent = `요약 저장 ${i}/${recs.length}`; const r = await sb.from('naver_settle').insert(recs.slice(i, i + 300)); if (r.error) throw r.error; }
          const by = new Map(); P.detail.forEach((d) => { if (!by.has(d.agency_code)) by.set(d.agency_code, []); by.get(d.agency_code).push({ k: d.kind, l: d.label, m: d.merchant, b: d.biz_no, f: d.first_pay, d: d.device, a: d.amount, pa: d.pay_amt, pc: d.pay_cnt, n: d.note }); });
          let batch = [], size = 0, done = 0;
          const flush = async () => { if (!batch.length) return; const r = await sb.from('naver_settle_detail').insert(batch); if (r.error) throw r.error; done += batch.length; btn.textContent = `상세 저장 ${done}/${by.size}`; batch = []; size = 0; };
          for (const [code, rs] of by) { batch.push({ month: P.month, agency_code: code, rows: rs }); size += rs.length; if (size > 6000) await flush(); }
          await flush();
          await sb.rpc('naver_ded_finish', { m: P.month });   // 이미 올린 지급차감이 있으면 이 달에 다시 반영
          toast(`${P.month} 저장 완료 — 확인 후 '대리점에 공개'를 눌러 주세요.`); st.nsMon = P.month; render();
        } catch (er) { fail(er); btn.disabled = false; btn.textContent = '다시 저장'; }
      };
    } catch (er) { pv.innerHTML = `<p class="hl">엑셀을 읽지 못했습니다: ${esc(er.message || er)}</p>`; }
  };
  inp.onchange = () => { if (inp.files[0]) take(inp.files[0]); inp.value = ''; };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) take(e.dataTransfer.files[0]); };
}

async function libSearchView(el, lib) {
  const q = st.libQ;
  el.innerHTML = `<div class="lib-head"><h2>"${esc(q)}" 검색 중…</h2></div>`;
  const idx = await loadLibIndex();
  const { terms, rows, partial } = libFind(lib, idx, q);
  const syn = terms.filter((t) => t.syn.length).map((t) => `${esc(t.w)} → ${t.syn.slice(0, 4).map(esc).join(', ')}`);
  el.innerHTML = `<div class="lib-head"><h2>"${esc(q)}" 검색 결과 ${rows.length}건</h2>
      <p class="muted">제목·설명·본문·첨부파일명과 첨부 PDF·이미지 안의 글자까지 찾았습니다. 띄어쓰기는 무시합니다.${syn.length ? `<br>같은 뜻으로도 찾음: ${syn.join(' / ')}` : ''}</p></div>
    ${partial ? '<div class="card lib-note">검색어가 모두 들어 있는 자료가 없어, 일부만 맞는 자료를 보여 드립니다.</div>' : ''}
    ${rows.length ? `<div class="lsr">${rows.map((r) => `<div class="card lsr-row">
      <div class="lsr-h" data-goto-page="${r.p.id}"><div><div class="lsr-t">${r.p.featured ? '<span class="star">★</span>' : ''}${esc(r.p.title)}</div>
        <div class="lsr-m">${esc(catPath(lib.cats, r.p.category_id).map((c) => c.name).join(' › '))}${r.p.summary ? ` · ${esc(r.p.summary)}` : ''}</div></div></div>
      ${r.spots.map((x) => `<button type="button" class="lsr-spot" data-pv="${esc(x.path)}" data-name="${esc(x.name)}" data-pg="${x.page}">
        <span class="lsr-f">${esc(x.name)}${x.multi ? ` · <b>${x.page}쪽</b>` : ''}</span><span class="lsr-s">${x.snip || '내용에서 찾음'}</span></button>`).join('')}
      ${r.more ? `<div class="lsr-more muted">첨부 안에서 ${r.more}곳 더 찾음 — 페이지를 열어 확인하세요</div>` : ''}
    </div>`).join('')}</div>`
    : `<div class="card empty">검색 결과가 없습니다.<br><span class="muted">다른 말로 찾아보거나, 아래 제품별 모아 보기를 이용해 보세요.</span></div>${libProdChips(lib, null)}`}
    ${idx.built ? `<p class="muted small lsr-foot">첨부 내용 색인: ${fmt(idx.built)} 기준 (새로 올린 파일은 최대 3시간 뒤부터 내용 검색에 잡힙니다)</p>` : ''}`;
  bindPageCards(el); bindProdChips(el);
  el.querySelectorAll('.lsr-spot').forEach((b) => b.onclick = () => openPreview(b.dataset.pv, b.dataset.name, Number(b.dataset.pg)));
}

async function viewLibEdit(main, lib) {
  const isNewP = st.libEdit.page === 'new';
  let p = { title: '', icon: '', body: '', sort: 0, featured: false, category_id: st.libEdit.cat }, files = [];
  if (!isNewP) {
    const r = await sb.from('lib_pages').select('*').eq('id', st.libEdit.page).single(); if (r.error) throw r.error; p = r.data;
    files = (await sb.from('common_files').select('*').eq('page_id', p.id).order('id')).data || [];
  }
  const catOpts = (pid, depth) => catChildren(lib.cats, pid).map((c) => `<option value="${c.id}" ${c.id === p.category_id ? 'selected' : ''}>${'　'.repeat(depth)}${esc(c.name)}</option>${catOpts(c.id, depth + 1)}`).join('');
  main.innerHTML = `<div class="bar"><button class="btn" id="back">← 취소</button><h2>${isNewP ? '새 페이지' : '페이지 편집'}</h2></div>
    <form class="card form-card wide" id="pf">
      <div class="row-icon"><label class="field"><span>아이콘</span><input type="text" name="icon" maxlength="4" value="${esc(p.icon)}"></label>
        <label class="field"><span>제목</span><input type="text" name="title" required maxlength="200" value="${esc(p.title)}"></label></div>
      <div class="row2"><label class="field"><span>분류</span><select name="category_id">${catOpts(null, 0)}</select></label>
        <label class="field"><span>순서 <small>(작을수록 위)</small></span><input type="text" name="sort" inputmode="numeric" value="${p.sort || ''}"></label></div>
      <label class="check"><input type="checkbox" name="featured" ${p.featured ? 'checked' : ''}> 추천 자료 (홈 '꼭 보세요'와 분류 맨 위에 표시)</label>
      <div class="field"><span>본문</span>${mdEditor('body', p.body, 18)}</div>
      ${files.length ? `<div class="field"><span>기존 첨부파일</span>${commonFilesHtml(files, true)}</div>` : ''}
      <label class="field"><span>첨부파일 추가 <small>(여러 개 가능, 파일당 50MB 이하 · 같은 이름이면 새 파일로 교체)</small></span><input type="file" name="files" multiple></label>
      <p class="hint">자료실은 모든 승인된 대리점이 볼 수 있습니다.</p>
      <button class="btn primary" id="sub">${isNewP ? '등록' : '저장'}</button><span class="progress" id="prog"></span>
    </form>`;
  bindMdEditors(main); bindRemoveFiles(main);
  main.querySelector('#back').onclick = () => { st.libEdit = null; render(); };
  main.querySelector('#pf').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target; const btn = main.querySelector('#sub'); btn.disabled = true;
    const newFiles = [...f.files.files];
    if (newFiles.some((x) => x.size > 50 * 1024 * 1024)) { btn.disabled = false; return toast('50MB를 넘는 파일이 있습니다.', true); }
    try {
      const row = { title: f.title.value.trim(), icon: f.icon.value.trim() || '', body: f.body.value,
                    category_id: Number(f.category_id.value), sort: parseInt(f.sort.value, 10) || 0, featured: f.featured.checked };
      let id = p.id;
      if (isNewP) {
        row.author_name = me.contact_name || me.email;
        const r = await sb.from('lib_pages').insert(row).select('id').single(); if (r.error) throw r.error; id = r.data.id;
      } else {
        const r = await sb.from('lib_pages').update(row).eq('id', id); if (r.error) throw r.error;
      }
      await removeSameName(files, newFiles);
      for (let i = 0; i < newFiles.length; i++) {
        main.querySelector('#prog').textContent = `파일 ${i + 1}/${newFiles.length} 올리는 중…`;
        await uploadCommon(newFiles[i], { page_id: id });
      }
      if (newFiles.length && !isNewP) await sb.from('lib_pages').update({ updated_at: new Date().toISOString() }).eq('id', id);
      toast(isNewP ? '페이지를 등록했습니다.' : '저장했습니다.');
      Object.assign(st, { libEdit: null, libPage: id }); render();
    } catch (err) { fail(err); btn.disabled = false; }
  };
}

// =====================================================================
//  통합 검색
// =====================================================================
async function viewSearch(main) {
  const q = st.gq;
  const like = `title.ilike.%${q}%,body.ilike.%${q}%`;
  let n, p, b, fq; await Promise.all([
    sb.from('notices').select('id,title,created_at,pinned,pin_until').or(like).order('created_at', { ascending: false }).limit(30),
    menuOn('library') ? Promise.all([loadLib(), loadLibIndex()]).then(([lib, idx]) => ({ data: libFind(lib, idx, q).rows.slice(0, 30).map((r) => ({ ...r.p, spot: r.spots[0] })) })) : { data: [] },
    sb.from('posts').select('id,title,kind,agency_code,last_activity').or(like).order('last_activity', { ascending: false }).limit(50),
    sb.from('faqs').select('id,question,category').or(`question.ilike.%${pgq(q)}%,answer.ilike.%${pgq(q)}%`).limit(30),
  ]).then((r) => { [n, p, b, fq] = r; return r; }).catch((e) => { throw e; });
  for (const r of [n, p, b, fq]) if (r.error) throw r.error;
  const total = (menuOn('notices') ? n.data.length : 0) + (menuOn('library') ? p.data.length : 0) + (menuOn('board') ? b.data.length : 0) + (menuOn('faq') ? fq.data.length : 0);
  const sec = (title, rows) => `<h3 class="section-title">${title} <span class="muted">${rows.length}</span></h3>
    <div class="card list">${rows.length ? rows.join('') : '<div class="empty small">결과 없음</div>'}</div>`;
  main.innerHTML = `<div class="bar"><h2>"${esc(q)}" 검색 결과 ${total}건</h2></div>
    ${!menuOn('notices') ? '' : sec('공지사항', n.data.map((x) => `<div class="item" data-sn="${x.id}"><span class="badge ${pinActive(x) ? 'notice' : 'gray'}">공지</span>
      <div class="t">${esc(x.title)}</div><div class="right">${fmt(x.created_at).slice(0, 10)}</div></div>`))}
    ${!menuOn('faq') ? '' : sec('FAQ', fq.data.map((x) => `<div class="item" data-sf="${x.id}"><span class="badge question">FAQ</span>
      <div><div class="t">${esc(x.question)}</div><div class="meta">${esc(x.category)}</div></div><div class="right"></div></div>`))}
    ${!menuOn('library') ? '' : sec('자료실', p.data.map((x) => `<div class="item" data-sp="${x.id}"><span class="badge file">자료</span>
      <div><div class="t">${esc(x.title)}</div>${x.spot ? `<div class="meta">${esc(x.spot.name)}${x.spot.multi ? ` ${x.spot.page}쪽` : ''}: ${x.spot.snip}</div>` : ''}</div><div class="right">${fmt(x.updated_at).slice(0, 10)}</div></div>`))}
    ${!menuOn('board') ? '' : sec(isAdmin() ? '대리점 게시판' : '1:1 문의', b.data.map((x) => `<div class="item" data-sb="${x.id}" data-ag="${esc(x.agency_code)}"><span class="badge ${x.kind}">${KIND[x.kind]}</span>
      <div><div class="t">${esc(x.title)}</div>${isAdmin() ? `<div class="meta">${esc(x.agency_code)} · ${esc(agencyName(x.agency_code))}</div>` : ''}</div>
      <div class="right">${fmt(x.last_activity).slice(0, 10)}</div></div>`))}`;
  main.querySelectorAll('[data-sf]').forEach((el) => el.onclick = () => { resetView(); Object.assign(st, { tab: 'faq', faqOpen: Number(el.dataset.sf), faqCat: '전체', faqQ: '' }); render(); });
  main.querySelectorAll('[data-sn]').forEach((el) => el.onclick = () => { resetView(); Object.assign(st, { tab: 'notices', noticeId: Number(el.dataset.sn) }); render(); });
  main.querySelectorAll('[data-sp]').forEach((el) => el.onclick = () => { resetView(); Object.assign(st, { tab: 'library', libPage: Number(el.dataset.sp), libQ: '' }); render(); });
  main.querySelectorAll('[data-sb]').forEach((el) => el.onclick = () => { resetView(); Object.assign(st, { tab: 'board', postId: Number(el.dataset.sb), agency: el.dataset.ag }); render(); });
}


// =====================================================================
//  홈 (로그인 첫 화면): 중요 공지 · 최근 공지 · 새 자료 · 자료실 바로가기
// =====================================================================
const plain = (mdText, n = 90) => (mdText || '').split('\n').filter((l) => !l.trim().startsWith('|')).join(' ').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#>*_`|~-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const daysAgo = (d) => (Date.now() - new Date(d).getTime()) / 864e5;
function ago(d) {
  const m = (Date.now() - new Date(d).getTime()) / 6e4;
  if (m < 60) return `${Math.max(1, Math.round(m))}분 전`;
  if (m < 1440) return `${Math.round(m / 60)}시간 전`;
  if (m < 1440 * 7) return `${Math.round(m / 1440)}일 전`;
  return fmt(d).slice(0, 10);
}

// ---------- 정책 요약 (홈 화면 · 로그인 팝업) ----------
let policyCache;
async function loadPolicy(refresh = false) {
  if (!refresh && policyCache !== undefined) return policyCache;
  try {   // 사이트에서 편집한 내용(DB)이 있으면 그것을 씀
    const { data, error } = await sb.from('site_settings').select('value').eq('key', 'policy').maybeSingle();
    if (!error && data?.value) return (policyCache = data.value);
    if (error && refresh) return null;
  } catch { if (refresh) return null; }
  try {
    // 저장소 캐시(기본 1시간) 때문에 옛 정책이 보이지 않게, 매번 새 주소로 받아 옴
    const { data: su, error } = await sb.storage.from(BUCKET).createSignedUrl('common/policy-summary.json', 60);
    if (error) throw error;
    const r = await fetch(`${su.signedUrl}&t=${Date.now()}`, { cache: 'no-store' });
    policyCache = r.ok ? await r.json() : null;
  } catch { policyCache = null; }
  return policyCache;
}
const won = (m) => `${(Math.round(m * 10) / 10).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}만원`;
function policyCardsHtml(P, compact = false) {
  return `<div class="pol-cards ${compact ? 'compact' : ''}">${P.cards.map((c, i) => `<article class="pol-card t-${esc(c.tone || 'gray')}" ${c.page ? `data-polpage="${esc(c.page)}"` : ''}>
    <div class="pol-top"><span class="pol-tag">${esc(c.tag)}</span>${c.until ? `<span class="pol-until">${esc(c.until)}</span>` : ''}</div>
    <div class="pol-unit">${esc(c.unit)}</div><div class="pol-big">${esc(c.big)}</div>
    ${compact ? '' : `<ul>${c.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`}
    ${c.page ? '<span class="pol-more">자세히 ›</span>' : ''}</article>`).join('')}</div>`;
}
// 커넥트 설치 실적 기반 추정. 계산은 원 단위, 정책 편집은 만원 단위.
// 순위에 담긴 월간 수량을 한 번만 사용한다. 전일 수량은 월간에 이미 포함된다.
function connectTerms(P) {
  const c = P?.calc?.connect;
  if (!c) return null;
  // 기존 정책의 장비당 17만원에는 100대당 300만원을 나눈 3만원이 포함돼 있다.
  const original = c.unitPay === 17 && c.storePay === 13 && c.equip === 1.5;
  const rule = c.income || (original ? {
    from:'2026-11-01', to:'2026-12-31', until:'2026-12-24', discount:2, extra:2, every:100, allocated:3
  } : null);
  if (!rule) return null;
  const date = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
  const money = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000000;
  const qty = n => Number.isSafeInteger(n) && n > 0;
  const rows = a => Array.isArray(a) && a.every(r => Array.isArray(r) && qty(r[0]) && money(r[1]))
    && new Set(a.map(r=>r[0])).size === a.length;
  if (![rule.from,rule.to,rule.until].every(date) || rule.from > rule.to ||
      ![c.unitPay,c.storePay,c.equip,rule.discount,rule.extra,rule.allocated].every(money) ||
      !qty(rule.every) || rule.allocated > c.unitPay || !rows(c.cum) || !rows(c.milestones) ||
      (rule.allocated && c.cum.some(([n]) => n === rule.every))) return null;
  return rule;
}
// 예상 수익 (12/16 사용자 기준): 이번 달 설치 대수 × 항목별 단가. 가맹점 1곳당 1대로 계산(추가 설치분 미반영),
// 즉시 할인은 적용한 것으로 보고 장비값 실부담 1.5만원. 단가는 정책 요약(장비당 17·가맹점당 13·장비값 1.5만원)과 맞을 때만 계산.
const INCOME_ITEMS = [
  ['장비당 지급', [['커넥트 설치 인센티브', 50000], ['특별 인센티브', 90000, '프로모션 종료 후 일괄 정산'], ['누적 설치 인센티브', 30000, '100대당 300만원을 대당으로 환산']]],
  ['가맹점당 지급', [['우수대리점 추가 인센티브', 70000], ['place+ 연동', 40000], ['페이스사인 첫 결제 이벤트', 20000]]],
  ['장비값', [['장비값 실부담', -15000, '305,000 − H/W 지원금 270,000 − 즉시 할인 20,000']]],
];
function connectEstimate(P, m) {
  const c = P?.calc?.connect, rule = connectTerms(P) || {}, from = rule.from || '2026-11-01', to = rule.to || '2026-12-31';
  const n = m?.monthly, date = String(m?.date || '');
  if (!Number.isSafeInteger(n) || n < 0) return { message: '설치 자료를 확인 중입니다.' };
  if (!c || c.unitPay !== 17 || c.storePay !== 13 || c.equip !== 1.5 || date < from || date > to)
    return { message: '해당 실적월의 수익 정책 확인이 필요합니다.' };
  const groups = INCOME_ITEMS.map(([g, items]) => [g, items.map(([label, unit, note]) => ({ label, unit, note, amount: unit * n }))]);
  const sum = groups.reduce((a, [, items]) => a + items.reduce((b, x) => b + x.amount, 0), 0);
  return { n, daily: m.daily, total: m.total, groups, sum, from, to };
}
const incomeNum = (n) => Number(n || 0).toLocaleString('ko-KR');
function incomeOne(m, P, showName) {
  const a = connectEstimate(P, m);
  const head = showName ? `<div class="ci-name">${esc(m.name || m.code)}${m.mine ? ' <small>(우리 대리점)</small>' : ''}</div>` : '';
  if (a.message) return `<div class="ci-one">${head}<p class="hint">${esc(a.message)}</p></div>`;
  const month = Number(String(m.date).slice(5, 7));
  return `<div class="ci-one">${head}
    <div class="ci-grid">
      <div><div class="ci-label">${month}월 예상 수익 · 부가세 별도</div><strong>${incomeNum(a.sum)}원</strong></div>
      <div><div class="ci-label">${month}월 설치</div><b>${incomeNum(a.n)}대</b><small>전일 ${incomeNum(a.daily)}대 포함</small></div>
      <div><div class="ci-label">누적 설치</div><b>${incomeNum(a.total)}대</b></div>
    </div>
    <div class="ci-lines">${a.groups.map(([g, items]) => `<div class="ci-g">${esc(g)}</div>${items.map((x) =>
      `<div><span>${esc(x.label)} <small>${incomeNum(Math.abs(x.unit))}원 × ${incomeNum(a.n)}${x.unit < 0 ? '대' : g === '가맹점당 지급' ? '곳' : '대'}</small></span><b>${x.amount < 0 ? '−' : ''}${incomeNum(Math.abs(x.amount))}원</b></div>`).join('')}`).join('')}
      <div class="ci-sum"><span>예상 합계 · 부가세 별도</span><b>${incomeNum(a.sum)}원</b></div></div></div>`;
}
function incomeCard(P, r, error) {
  const label = '커넥트 예상 수익';
  if (error) return `<section class="ci"><b>${label}</b><p class="hint">순위 조회에 실패했습니다. 잠시 후 다시 열어 주세요.</p></section>`;
  const ms = (r?.members || []).map((m) => ({ ...m, date: r.date }));
  if (!ms.length) return `<section class="ci"><b>${label}</b><p class="hint">순위 자료 또는 대리점 코드 연결을 확인 중입니다.</p></section>`;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
  return `<section class="ci" aria-label="${label}">
    <div class="ci-top"><h3>${label}</h3><small>${esc(r.date)} 설치분까지 · ${esc(r.base_date)} 기준${r.base_date < today ? ' · 최신 자료 대기' : ''}</small></div>
    ${ms.length > 1 ? '<p class="hint">순위는 두 대리점 합산, 수익은 대리점별로 따로 계산합니다.</p>' : ''}
    ${ms.map((m) => incomeOne(m, P, ms.length > 1)).join('')}
    <p class="ci-note">이번 달 설치 대수 기준이며, 가맹점 1곳당 1대로 계산해 <b>기존 가맹점 추가 설치분은 반영되지 않습니다</b>. 즉시 할인을 적용한 장비값 1.5만원을 뺐고, 순승인 등 지급 요건 충족을 가정한 예상치입니다. place+ 연동·페이스사인 이벤트 일부는 네이버가 대리점 직원에게 직접 지급합니다. 유지보수료·이지QR 제외, 실제 금액은 정산·지급에서 확인하세요.</p></section>`;
}
function bindIncome() {}

function policyCalc(P, n, m) {
  const C = P.calc.connect, Q = P.calc.qr, rows = [];
  if (n > 0 && C.unitPay !== undefined) {   // 가맹점마다 1대 설치 기준
    rows.push([`장비당 인센티브 (${n}대 × ${C.unitPay}만 · 설치·특별·누적)`, n * C.unitPay]);
    rows.push([`가맹점당 인센티브 (${n}곳 × ${C.storePay}만 · 우수대리점 추가·place+·페이스사인)`, n * C.storePay]);
    rows.push([`장비값 실부담 (${n}대 × ${C.equip}만)`, -n * C.equip]);
    for (const [every, amt] of C.cum) { const k = Math.floor(n / every); if (k) rows.push([`누적 설치 인센티브 (${every.toLocaleString()}대당 ${won(amt)} × ${k})`, k * amt]); }
    for (const [at, amt] of C.milestones) if (n >= at) rows.push([`누적 ${at.toLocaleString()}대 달성`, amt]);
  } else if (n > 0) {
    rows.push([`Npay connect 대리점 수령액 (${n}대 × ${C.per}만)`, n * C.per]);
    rows.push([`H/W 설치수수료 (${n}대 × ${C.hw}만)`, n * C.hw]);
    for (const [every, amt] of C.cum) { const k = Math.floor(n / every); if (k) rows.push([`누적 설치 인센티브 (${every.toLocaleString()}대당 ${won(amt)} × ${k})`, k * amt]); }
    for (const [at, amt] of C.milestones) if (n >= at) rows.push([`누적 ${at.toLocaleString()}대 달성`, amt]);
  }
  if (m > 0) {
    rows.push([`이지QR 설치 (${m}곳 × ${Q.per}만)`, m * Q.per]);
    const tier = [...Q.tiers].reverse().find(([at]) => m >= at);
    if (tier) rows.push([`이지QR 우수 대리점 (${tier[0]}곳 이상)`, tier[1]]);
  }
  return rows;
}
function policyHtml(P) {
  return `<div class="pol">
    <p class="pol-head"><span class="pol-period">${esc(P.period)}</span> ${esc(P.headline)}</p>
    ${policyCardsHtml(P)}
    <section class="pol-calc"><h4>수량별 모의 계산</h4><p class="hint">아래는 직접 입력한 수량 기준입니다. 홈의 예상 수익은 실제 월간 설치 대수와 누적 구간 달성 여부로 계산합니다.</p>
      <div class="pol-in"><label>Npay connect 설치 가맹점 <input type="number" min="0" step="1" value="10" id="pcN"> 곳 <small class="muted">(가맹점마다 1대)</small></label>
        <label>네이버 이지QR 설치 <input type="number" min="0" step="1" value="50" id="pcM"> 곳</label></div>
      <div id="pcOut"></div></section>
    <ul class="pol-notes">${(P.notes || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>`;
}
function bindPolicy(root, P) {
  const out = root.querySelector('#pcOut');
  const upd = () => {
    const n = Math.max(0, Math.floor(Number(root.querySelector('#pcN')?.value) || 0)), m = Math.max(0, Math.floor(Number(root.querySelector('#pcM')?.value) || 0));
    const rows = policyCalc(P, n, m), sum = rows.reduce((a, r) => a + r[1], 0);
    if (out) out.innerHTML = rows.length ? `<table class="pol-tbl">${rows.map(([l, v]) => `<tr><td>${esc(l)}</td><td>${won(v)}</td></tr>`).join('')}
      <tr class="sum"><td>예상 합계 (VAT 별도)</td><td>${won(sum)}</td></tr></table>` : '<div class="muted">설치 수량을 넣어 보세요.</div>';
  };
  root.querySelectorAll('#pcN, #pcM').forEach((i) => i.oninput = upd); upd();
  root.querySelectorAll('[data-polpage]').forEach((el) => el.onclick = async () => {
    const { data } = await sb.from('lib_pages').select('id').eq('title', el.dataset.polpage).limit(1).maybeSingle();
    document.querySelectorAll('.modal-bg').forEach((x) => x.remove());
    resetView(); Object.assign(st, { tab: 'library', libPage: data?.id || null, libCat: null }); window.scrollTo(0, 0); render();
  });
}
// 정책 요약 편집 (총관리자): 카드·안내 문구·계산기 숫자를 사이트에서 바로 고침 → site_settings('policy')
const TONES = [['green', '초록'], ['lime', '연두'], ['red', '빨강'], ['gray', '회색'], ['blue', '파랑']];
const pairsTxt = (a) => (a || []).map(([x, y]) => `${x}:${y}`).join(', ');
const pairsParse = (t) => String(t || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean).map((x) => {
  const [a, b] = x.split(':').map((y) => Number(String(y).replace(/[^\d.]/g, ''))); if (!a || !b) throw new Error(`"${x}" 형식이 잘못됐습니다 (예: 100:300)`); return [a, b]; });
function editPolicy(P0) {
  const P = JSON.parse(JSON.stringify(P0 || { title: '', period: '', headline: '', cards: [], calc: { connect: {}, qr: {} }, notes: [] }));
  const C = P.calc?.connect || {}, Q = P.calc?.qr || {};
  const rule = C.income || connectTerms(P) || {};
  let uid = 0;
  const cardHtml = (c = {}, i) => `<fieldset class="pe-card" data-uid="${++uid}"><legend>카드 ${i + 1} <button type="button" class="link danger" data-pedel>삭제</button></legend>
    <div class="pe-g3"><label class="field"><span>꼬리표</span><input data-k="tag" value="${esc(c.tag || '')}" placeholder="Npay connect"></label>
      <label class="field"><span>색</span><select data-k="tone">${TONES.map(([v, l]) => `<option value="${v}" ${c.tone === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field"><span>기한 표시</span><input data-k="until" value="${esc(c.until || '')}" placeholder="~12.31"></label></div>
    <div class="pe-g2"><label class="field"><span>작은 설명</span><input data-k="unit" value="${esc(c.unit || '')}" placeholder="가맹점 1곳·1대 설치 시 순수익"></label>
      <label class="field"><span>큰 숫자</span><input data-k="big" value="${esc(c.big || '')}" placeholder="28.5만원"></label></div>
    <label class="field"><span>세부 내용 (한 줄에 하나 · 팝업에서 보임)</span><textarea data-k="lines" rows="3">${esc((c.lines || []).join('\n'))}</textarea></label>
    <label class="field"><span>'자세히' 누르면 열 자료실 페이지 제목 (비우면 없음)</span><input data-k="page" value="${esc(c.page || '')}"></label></fieldset>`;
  modal('정책 요약 편집', `<div class="pe">
    <p class="hint">홈 '정책 요약' 카드, 로그인 정책 팝업, 수익 계산기에 쓰이는 내용입니다. 저장하면 바로 반영됩니다. 금액은 VAT 별도로 적어 주세요.</p>
    <div class="pe-g2"><label class="field"><span>제목</span><input name="title" value="${esc(P.title || '')}" required></label>
      <label class="field"><span>기간</span><input name="period" value="${esc(P.period || '')}" placeholder="2026.11.01 ~ 12.31"></label></div>
    <label class="field"><span>한 줄 요약 (팝업 맨 위)</span><input name="headline" value="${esc(P.headline || '')}"></label>
    <h4 class="pe-h">카드 <small class="muted">(홈에는 2×2로 보이니 4개를 권장)</small></h4>
    <div class="pe-ordbox"><div class="pe-ordh">순서 바꾸기 <small class="muted">☰를 잡고 끌어 놓으세요 · 위에서부터 홈 왼쪽 위 → 오른쪽 위 → 왼쪽 아래 → 오른쪽 아래</small></div><ol id="peOrder" class="pe-order"></ol></div>
    <div id="peCards">${(P.cards || []).map(cardHtml).join('')}</div>
    <button type="button" class="btn small" id="peAdd">＋ 카드 추가</button>
    <h4 class="pe-h">수익 계산기 숫자 <small class="muted">(단위: 만원)</small></h4>
    <div class="pe-g3"><label class="field"><span>Npay 장비당 받는 금액</span><input name="unitPay" type="number" step="0.1" value="${C.unitPay ?? ''}"></label>
      <label class="field"><span>Npay 가맹점당 받는 금액</span><input name="storePay" type="number" step="0.1" value="${C.storePay ?? ''}"></label>
      <label class="field"><span>Npay 장비값 실부담</span><input name="equip" type="number" step="0.1" value="${C.equip ?? ''}"></label></div>
    <div class="pe-g2"><label class="field"><span>Npay 누적 인센티브 (대수:금액, 반복 지급)</span><input name="cum" value="${esc(pairsTxt(C.cum))}" placeholder="1000:1000"></label>
      <label class="field"><span>Npay 달성 보너스 (대수:금액, 1회)</span><input name="milestones" value="${esc(pairsTxt(C.milestones))}" placeholder="3000:3000, 5000:5000"></label></div>
    <h4 class="pe-h">순위 연동 예상 수익 <small>단위는 만원, 시작일은 매월 1일</small></h4>
    <p class="hint">정책 시작일을 비우면 자동 계산을 중지합니다. 장비당 금액에 포함된 누적 환산분은 먼저 뺀 뒤 구간 달성 시에만 더합니다. 위 반복 지급 칸에는 같은 구간을 다시 넣지 마세요.</p>
    <div class="pe-g3">${[['from','정책 시작일'],['to','정책 종료일'],['until','즉시 할인 주문 마감일']].map(([k,label])=>
      `<label class="field"><span>${label}</span><input type="date" name="income_${k}" value="${esc(rule[k]||'')}"></label>`).join('')}</div>
    <div class="pe-g2">${[['allocated','장비당 누적 환산분'],['every','반복 지급 기준 (대)'],['discount','즉시 할인액'],['extra','추가 장비 실부담 차액']].map(([k,label])=>
      `<label class="field"><span>${label}</span><input type="number" min="0" step="${k==='every'?1:0.1}" name="income_${k}" value="${esc(rule[k]??'')}"></label>`).join('')}</div>
    <div class="pe-g2"><label class="field"><span>이지QR 가맹점당 금액</span><input name="qrPer" type="number" step="0.1" value="${Q.per ?? ''}"></label>
      <label class="field"><span>이지QR 우수 대리점 (곳:금액)</span><input name="qrTiers" value="${esc(pairsTxt(Q.tiers))}" placeholder="50:250, 100:600"></label></div>
    <label class="field"><span>아래 안내 문구 (한 줄에 하나)</span><textarea name="notes" rows="4">${esc((P.notes || []).join('\n'))}</textarea></label>
    <label class="pe-chk"><input type="checkbox" name="repop" checked> 대리점에게 정책 팝업 다시 띄우기 <small class="muted">(내용이 크게 바뀌었을 때. 끄면 오타 수정처럼 조용히 반영)</small></label>
  </div>`, async (v, f) => {
    const cards = [...f.querySelectorAll('.pe-card')].map((el) => { const g = (k) => el.querySelector(`[data-k="${k}"]`).value.trim();
      return { tag: g('tag'), tone: g('tone'), big: g('big'), unit: g('unit'), until: g('until'), lines: g('lines').split('\n').map((x) => x.trim()).filter(Boolean), ...(g('page') ? { page: g('page') } : {}) }; })
      .filter((c) => c.tag || c.big);
    if (!cards.length) throw new Error('카드를 1개 이상 넣어 주세요.');
    const num = (x) => (x === '' || x == null ? undefined : Number(x));
    const value = { ...P, title: v.title.trim(), period: v.period.trim(), headline: v.headline.trim(), cards,
      calc: { ...P.calc, connect: { ...C, unitPay: num(v.unitPay), storePay: num(v.storePay), equip: num(v.equip), per: (num(v.unitPay) || 0) + (num(v.storePay) || 0) - (num(v.equip) || 0), hw: 0,
        cum: pairsParse(v.cum), milestones: pairsParse(v.milestones) }, qr: { ...Q, per: num(v.qrPer), tiers: pairsParse(v.qrTiers) } },
      notes: v.notes.split('\n').map((x) => x.trim()).filter(Boolean),
      version: v.repop ? `site-${new Date().toISOString().slice(0, 16)}` : (P.version || 'site') };
    const income = value.calc.connect.income = {from:v.income_from,to:v.income_to,until:v.income_until,
      discount:num(v.income_discount),extra:num(v.income_extra),every:num(v.income_every),allocated:num(v.income_allocated)};
    if (income.from && (!income.from.endsWith('-01') || !connectTerms(value))) throw new Error('순위 연동 기간, 단가, 반복 구간 중복을 확인하세요. 시작일은 1일이어야 합니다.');
    const { error } = await sb.from('site_settings').upsert({ key: 'policy', value }, { onConflict: 'key' });
    if (error) throw new Error(error.message.includes('site_settings') ? '정책 편집 기능을 쓰려면 데이터베이스 변경(v12_site_settings.sql)을 먼저 적용해야 합니다.' : error.message);
    policyCache = value; toast('정책 내용을 저장했습니다'); render();
  }, '저장', true);
  const box = document.querySelector('#peCards'), ord = document.querySelector('#peOrder');
  const bindDel = () => box.querySelectorAll('[data-pedel]').forEach((b) => b.onclick = () => { if (confirm('이 카드를 삭제할까요?')) { b.closest('.pe-card').remove(); renum(); } });
  const label = (el) => { const g = (k) => el.querySelector(`[data-k="${k}"]`)?.value.trim(); return `${g('tag') || '(꼬리표 없음)'}${g('big') ? ` · ${g('big')}` : ''}`; };
  const drawOrder = () => { ord.innerHTML = [...box.querySelectorAll('.pe-card')].map((el, i) => `<li data-u="${el.dataset.uid}"><span class="pe-grip" aria-label="끌어서 순서 바꾸기">☰</span><b>${i + 1}</b><span class="pe-ol t-${esc(el.querySelector('[data-k="tone"]').value)}">${esc(label(el))}</span></li>`).join(''); };
  const renum = () => { box.querySelectorAll('.pe-card legend').forEach((l, i) => l.firstChild.textContent = `카드 ${i + 1} `); drawOrder(); };
  const applyOrder = () => { [...ord.children].forEach((li) => box.appendChild(box.querySelector(`.pe-card[data-uid="${li.dataset.u}"]`))); renum(); };
  // 끌어서 순서 바꾸기 (마우스·터치 모두) — 끄는 동안엔 DOM을 옮기지 않고 위치만 움직여 손가락을 놓치지 않게 함
  ord.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('li'); if (!li || e.button > 0) return;
    e.preventDefault();
    const items = [...ord.children], from = items.indexOf(li);
    const rects = items.map((x) => x.getBoundingClientRect()), h = rects[from].height + 6, y0 = e.clientY;
    let to = from;
    try { li.setPointerCapture(e.pointerId); } catch { /* 일부 브라우저 */ }
    li.classList.add('drag');
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      ev.preventDefault();
      const dy = ev.clientY - y0; li.style.transform = `translateY(${dy}px)`;
      const cy = rects[from].top + rects[from].height / 2 + dy;
      to = rects.filter((r, i) => i !== from && cy > r.top + r.height / 2).length;
      items.forEach((x, i) => { if (i === from) return; x.style.transform = from < to && i > from && i <= to ? `translateY(${-h}px)` : from > to && i >= to && i < from ? `translateY(${h}px)` : ''; });
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      items.forEach((x) => { x.style.transform = ''; }); li.classList.remove('drag');
      if (to !== from) { const rest = items.filter((x) => x !== li); ord.insertBefore(li, rest[to] || null); applyOrder(); }
    };
    window.addEventListener('pointermove', move, { passive: false }); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  });
  box.addEventListener('input', (e) => { if (e.target.matches('[data-k="tag"],[data-k="big"],[data-k="tone"]')) drawOrder(); });
  box.addEventListener('change', (e) => { if (e.target.matches('[data-k="tone"]')) drawOrder(); });
  document.querySelector('#peAdd').onclick = () => { box.insertAdjacentHTML('beforeend', cardHtml({}, box.children.length)); bindDel(); renum(); };
  bindDel(); drawOrder();
}

// 정책 팝업: 대리점은 로그인할 때마다(브라우저 창 기준 1회) 보여 주고, [오늘 하루 보지 않기]를 누르면 그날은 안 보임
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function showPolicy(P, auto = false) {
  try { sessionStorage.setItem('policy_shown_' + P.version, '1'); } catch { /* 저장 불가 환경 */ }
  modal(`${P.title}`, `<div id="polBox">${policyHtml(P)}</div>`, async () => {}, '확인했어요', true);
  const box = document.querySelector('#polBox'); if (box) bindPolicy(box, P);
  if (auto) {
    const btns = box?.closest('.modal')?.querySelector('.modal-btns');
    if (btns) {
      const skip = document.createElement('button'); skip.type = 'button'; skip.className = 'btn ghost pol-skip'; skip.textContent = '오늘 하루 보지 않기';
      skip.onclick = () => { try { localStorage.setItem('policy_hide_' + P.version, todayKey()); } catch {} box.closest('.modal-bg')?.remove(); };
      btns.prepend(skip);
    }
  }
}
function policySeen(P) {
  try { return localStorage.getItem('policy_hide_' + P.version) === todayKey() || !!sessionStorage.getItem('policy_shown_' + P.version); } catch { return true; }
}
// 로그인 알림 팝업이 떠 있으면 닫힌 뒤에 정책 팝업을 띄움
function showPolicyAuto(P) {
  const tick = () => { if (document.querySelector('.modal-bg')) return setTimeout(tick, 400); if (!policySeen(P)) showPolicy(P, true); };
  setTimeout(tick, 300);
}

// =====================================================================
//  네이버 커넥트 설치 순위 (홈 카드) — 다른 대리점명·수량은 가리고 '우리 대리점'만 공개
// =====================================================================
let rankSnap = null, rankPolicy = null;   // rankPolicy: 본사 '대리점 미리보기' 예상 수익 계산용 정책
const rkNorm = (s) => String(s || '').normalize('NFC').replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|[\s().·,-]/g, '').toLowerCase();
const rkTest = (n) => /테스트|test/i.test(n);
const RK_MODES = [['d', '일간'], ['m', '이번 달'], ['t', '누적']];
const rkLbl = (m) => (m === 'd' ? '어제' : m === 'm' ? '이번 달' : '누적');
function rkRank(rows, mode) {
  const list = (rows || []).filter((r) => !rkTest(r.n)).map((r) => ({ ...r, v: mode === 'd' ? r.d : mode === 'm' ? r.m : r.t })).sort((a, b) => b.v - a.v || (mode === 'd' ? b.m - a.m : 0));
  let rank = 0, prev = null;
  list.forEach((r, i) => { if (r.v !== prev) { rank = i + 1; prev = r.v; } r.rank = rank; });
  return list;
}
// 합쳐서 순위 매기는 대리점 (scripts/rank-merge.mjs 와 같게 유지) — 수량을 더해 한 줄로, 원래 값은 of 에
const RANK_MERGES = [
  { name: 'J정보통신+FM정진정보통신', members: ['J정보통신', 'FM정진정보통신'], codes: ['759', '516'] },
];
function mergeRankRows(rows) {
  let out = [...rows];
  for (const g of RANK_MERGES) {
    const parts = [];
    out.forEach((r) => { if (r.n === g.name && r.of) parts.push(...r.of); else if (g.members.includes(r.n)) parts.push({ n: r.n, d: r.d || 0, m: r.m || 0, t: r.t || 0 }); });
    if (!parts.length) continue;
    const sum = (k) => parts.reduce((a, p) => a + (p[k] || 0), 0);
    out = out.filter((r) => r.n !== g.name && !g.members.includes(r.n));
    out.push({ n: g.name, d: sum('d'), m: sum('m'), t: sum('t'), of: parts });
  }
  return out;
}
function rkParse(text) {
  const lines = String(text || '').split(/\r?\n/);
  const base = (text.match(/(\d{4}-\d{2}-\d{2})/) || [])[1];
  const hi = lines.findIndex((l) => /^대리점명\s+전일설치수량\s+이번달설치수량\s+누적설치수량\s*$/.test(l.trim()));
  if (!base) throw new Error('기준일(예: 2026-11-27)을 찾지 못했습니다. 메일 내용을 처음부터 끝까지 붙여넣어 주세요.');
  if (hi < 0) throw new Error("'누적설치 전체' 표를 찾지 못했습니다. 메일 내용을 처음부터 끝까지 붙여넣어 주세요.");
  const num = (x) => { const v = String(x ?? '').replace(/[,\s]/g, ''); return v === '-' || v === '' ? 0 : Number(v) || 0; };
  const rows = [];
  for (const l of lines.slice(hi + 1)) {
    const c = l.split(/\t| {2,}/).map((x) => x.trim()).filter((x, i) => i === 0 || x !== '');
    if (c.length < 4 || !c[0]) { if (rows.length) break; continue; }
    rows.push({ n: c[0], d: num(c[1]), m: num(c[2]), t: num(c[3]) });
  }
  if (!rows.length) throw new Error('표 안에 대리점 행이 없습니다.');
  const tot = text.match(/\d{4}-\d{2}-\d{2}[^\t\n]*\t(\d+)/);
  // 메일 날짜 = 설치한 날(전날) → 포털에는 메일 받은 날(다음 날) 기준으로 저장 (사용자 결정 2026-12-04)
  const recv = new Date(Date.parse(base + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);
  return { base_date: recv, rows: mergeRankRows(rows), total: tot ? Number(tot[1]) : rows.reduce((a, r) => a + r.t, 0) };
}
let rankMap = new Map(), rankAuto = new Set(), agDir = new Map();
// 대리점 화면: 내 순위만 (다른 대리점 이름·수량은 가림)
function myRankCard(r, error) {
  const date = r?.base_date ? String(r.base_date).slice(5).replace('-', '.') + ' 기준' : '';
  const tabs = [...RK_MODES, ['income', '예상 수익']];
  return `<div class="card rk">
    <div class="rk-head"><h3>네이버 커넥트 설치 순위</h3><span class="rk-date">${esc(date)}</span></div>
    <div class="rk-ctl"><div class="rk-seg rk-agency">${tabs.map(([key, label]) =>
      `<button type="button" data-rkmode="${key}" aria-pressed="${key === 't'}" class="${key === 't' ? 'on' : ''}">${label}</button>`).join('')}</div></div>
    <div data-rk-results>${myRankResults(r,'t',error)}</div>
    <div data-rk-income hidden></div></div>`;
}
function bindMyRank(root, r, policy, error) {
  const box = root.querySelector('#rkBox');
  if (!box) return;
  const results = box.querySelector('[data-rk-results]');
  const income = box.querySelector('[data-rk-income]');
  const buttons = box.querySelectorAll('[data-rkmode]');
  buttons.forEach(button => button.addEventListener('click', () => {
    const mode = button.dataset.rkmode;
    buttons.forEach(b => {
      b.classList.toggle('on', b === button);
      b.setAttribute('aria-pressed', String(b === button));
    });
    results.hidden = mode === 'income';
    income.hidden = !results.hidden;
    if (!results.hidden) results.innerHTML = myRankResults(r, mode, error);
    else if (!income.firstElementChild) {
      income.innerHTML = incomeCard(policy, r, error);
      bindIncome(income, policy, r);
    }
  }));
}
function myRankResults(r, mode, error) {
  if (error) return '<p class="rk-empty">순위를 불러오지 못했습니다.</p>';
  if (!r?.found) return '<p class="rk-empty">우리 대리점의 개별 순위 자료가 없습니다.</p>';
  const P = mode === 'm' ? r.pm : mode === 'd' ? r.pd : r.pt;
  const medal = (k) => (k === 1 ? '🥇' : k === 2 ? '🥈' : k === 3 ? '🥉' : `${k}위`);
  const d = String(r.base_date).slice(5).replace('-', '.');
  if (!P) return '<p class="rk-empty">순위는 다음 갱신부터 보입니다.</p>';
  if (mode === 'd' && !P.v) return `
    <div class="rk-me"><div class="rk-big">-</div><div><div class="rk-who">${esc(agencyName(me.agency_code))}</div><div class="rk-sub">${esc(d)} 설치 <b>0대</b></div>
    <div class="rk-sub2">이번 달 +${r.m.toLocaleString()}대 · 누적 ${r.t.toLocaleString()}대</div>
    <div class="rk-next">1대만 설치해도 일간 순위에 올라갑니다</div></div></div>`;
  let html = '', last = -1;
  const idx = (P.ranks || []).filter((x) => P.i <= 3 ? x.i <= 4 : x.i <= 2 || Math.abs(x.i - P.i) <= 1);
  for (const x of idx) {
    if (last >= 0 && x.i > last + 1) html += '<li class="rk-gap">⋯</li>';
    const mine = x.i === P.i;
    html += `<li class="${mine ? 'me' : ''}"><span class="rk-r">${medal(x.rank)}</span>${mine ? `<span class="rk-nm">우리 대리점</span><b>${P.v.toLocaleString()}대</b>` : '<span class="rk-mask">●●●●● 대리점</span>'}</li>`;
    last = x.i;
  }
  const top = Math.max(1, Math.ceil(P.rank / P.n * 100));
  const mv = r.prev && mode === 't' ? r.prev.rank - P.rank : null;
  return `
    <div class="rk-me"><div class="rk-big">${P.rank}<small>위</small></div><div><div class="rk-who">${(r.members || []).length > 1 ? esc(r.members.map((x) => x.name).join(' + ')) + ' 합산' : esc(agencyName(me.agency_code))}</div>
      <div class="rk-sub">${mode === 'd' ? esc(d) : rkLbl(mode)} <b>${P.v.toLocaleString()}대</b> · ${mode === 'd' ? '' : `상위 ${top}% · `}전체 ${P.n.toLocaleString()}곳</div>
      <div class="rk-sub2">${mode === 't' ? `이번 달 +${r.m.toLocaleString()}대 · 어제 +${r.d.toLocaleString()}대` : mode === 'm' ? `누적 ${r.t.toLocaleString()}대 · 어제 +${r.d.toLocaleString()}대` : `이번 달 +${r.m.toLocaleString()}대 · 누적 ${r.t.toLocaleString()}대`}
        ${mv ? ` · 한 달 전보다 <b class="${mv > 0 ? 'up' : 'down'}">${mv > 0 ? '▲' : '▼'}${Math.abs(mv)}계단</b>` : ''}</div>
      ${P.gap ? `<div class="rk-next">한 계단 위까지 <b>${P.gap.toLocaleString()}대</b></div>` : '<div class="rk-next">1위입니다!</div>'}</div></div>
    <ol class="rk-list">${html}</ol>
    <div class="rk-foot"><span>다른 대리점 이름·수량은 공개되지 않습니다</span></div>`;
}
function rankMapDialog(done) {
  const rows = (rankSnap?.rows || []).filter((r) => !rkTest(r.n)).sort((a, b) => b.t - a.t);
  const dupN = new Map(); rows.forEach((r) => dupN.set(r.n, (dupN.get(r.n) || 0) + 1));
  const byName = new Map(); rankMap.forEach((nm, c) => byName.set(nm, c));
  const dirList = [...agDir].sort((a, b) => Number(a[0]) - Number(b[0]));
  const st0 = (r) => { const c = byName.get(r.n); return dupN.get(r.n) > 1 ? 'dup' : !c ? 'none' : rankAuto.has(c) ? 'auto' : 'ok'; };
  const cnt = { all: rows.length, none: 0, auto: 0, dup: 0, ok: 0 }; rows.forEach((r) => cnt[st0(r)]++);
  const lbl = { none: '미매칭', auto: '추정', dup: '⚠ 같은 이름 여러 곳', ok: '매칭' };
  let filter = cnt.none ? 'none' : 'all';
  const w = modal('순위표 대리점 대리점코드 매핑', `
    <p class="hint">설치현황 메일의 <b>전체 ${rows.length}곳</b>을 전사 대리점 코드표(${agDir.size}곳)와 맞춥니다. 코드칸에 코드나 이름을 입력하면 목록에서 고를 수 있습니다. 추정은 이름이 비슷해서 자동으로 맞춘 것이니 확인 후 저장하세요.</p>
    <div class="rkm-tabs">${['none', 'auto', 'dup', 'ok', 'all'].map((k) => `<button type="button" data-rkf="${k}">${k === 'all' ? '전체' : lbl[k]} <em>${cnt[k]}</em></button>`).join('')}</div>
    <input type="search" class="rk-q" id="rkmQ" placeholder="순위표 이름·코드 찾기">
    <datalist id="rkmDir">${dirList.map(([c, nm]) => `<option value="${esc(c)} ${esc(nm)}"></option>`).join('')}</datalist>
    <div class="rkm-list" id="rkmList">${rows.map((r, i) => { const c = byName.get(r.n) || '', s0 = st0(r);
      return `<div class="rkm-row s-${s0}" data-s="${s0}" data-i="${i}" data-q="${esc(rkNorm(r.n) + ' ' + c)}"><span class="rkm-ag"><b>${esc(r.n)}</b><small>누적 ${r.t.toLocaleString()}대${dupN.get(r.n) > 1 ? ' · 같은 이름 ' + dupN.get(r.n) + '곳 (구분 불가)' : ''}</small></span>
        <input list="rkmDir" name="m_${i}" value="${c ? esc(c + ' ' + (agDir.get(c) || '')) : ''}" placeholder="코드 입력" autocomplete="off">${s0 === 'auto' ? '<em>추정</em>' : ''}</div>`; }).join('')}</div>`,
  async (v) => {
    const up = [], del = [], now = new Date().toISOString();
    rows.forEach((r, i) => {
      const raw = String(v['m_' + i] || '').trim(), code = (raw.match(/^\d+/) || [])[0] || '', old = byName.get(r.n) || '';
      if (raw && !code) throw new Error(`'${r.n}'의 코드를 숫자로 입력해 주세요.`);
      if (code && !agDir.has(code)) throw new Error(`코드 ${code}는 전사 코드표에 없습니다 ('${r.n}').`);
      if (code && (code !== old || rankAuto.has(code))) up.push({ agency_code: code, rank_name: r.n, auto: false, updated_at: now });
      if (old && old !== code) del.push(old);
    });
    const dupCode = up.map((x) => x.agency_code).filter((c, i, a) => a.indexOf(c) !== i);
    if (dupCode.length) throw new Error(`코드 ${dupCode[0]}가 두 곳에 들어갔습니다.`);
    const delOnly = del.filter((c) => !up.some((x) => x.agency_code === c));
    if (delOnly.length) { const { error } = await sb.from('connect_rank_map').delete().in('agency_code', delOnly); if (error) throw error; }
    if (up.length) { const { error } = await sb.from('connect_rank_map').upsert(up, { onConflict: 'agency_code' }); if (error) throw error; }
    delOnly.forEach((c) => { rankMap.delete(c); rankAuto.delete(c); });
    up.forEach((x) => { [...rankMap].forEach(([c, nm]) => { if (nm === x.rank_name && c !== x.agency_code) rankMap.delete(c); }); rankMap.set(x.agency_code, x.rank_name); rankAuto.delete(x.agency_code); });
    toast(`매핑 ${up.length}건 저장${delOnly.length ? ` · ${delOnly.length}건 해제` : ''}`); done();
  }, '저장', true);
  const box = document.querySelector('#rkmList'), q = document.querySelector('#rkmQ');
  const apply = () => { const t = rkNorm(q.value); box.querySelectorAll('.rkm-row').forEach((el) => { el.hidden = !((filter === 'all' || el.dataset.s === filter) && (!t || el.dataset.q.includes(t))); });
    document.querySelectorAll('[data-rkf]').forEach((b) => b.classList.toggle('on', b.dataset.rkf === filter)); };
  document.querySelectorAll('[data-rkf]').forEach((b) => b.onclick = () => { filter = b.dataset.rkf; apply(); });
  liveSearch(q, apply); apply();
  return w;
}

// 내가 관리하는 대리점 코드: 총관리자는 '총관리자 직접'(담당자 미지정)+본인 지정, 본사 담당자는 본인 지정
const myManagedCodes = () => new Set(agencies.filter((a) => (isSuper() ? (!a.manager_id || a.manager_id === me.id) : a.manager_id === me.id)).map((a) => a.code));
// 본사 '대리점 미리보기'용: v50 my_connect_rank와 같은 모양(members)을 순위표 줄에서 만듦. 759·516 합산 줄이면 양사 각각
function rankPreviewIncome(snap, row, code) {
  if (!row) return { base_date: snap.base_date, members: [] };
  const actual = new Date(Date.parse(snap.base_date) - 86400000).toISOString().slice(0, 10);
  const day1 = actual.slice(8) === '01';
  const one = (r, c) => ({ code: c, name: agencies.find((a) => a.code === c)?.name || agDir.get(c) || r.n, mine: c === code, daily: r.d || 0,
    monthly: day1 && !r.m ? (r.d || 0) : (r.m || 0), total: r.t || 0 });
  const MERGE = { J정보통신: '759', FM정진정보통신: '516' };
  const members = Array.isArray(row.of) ? (['759', '516'].includes(code) ? row.of.filter((x) => MERGE[x.n]).map((x) => one(x, MERGE[x.n])) : [])
    : [one(row, code)];
  return { base_date: snap.base_date, date: actual, members };
}
function rankAgencyOptions() {
  const portal = agencies.map(a => [a.code, a]);
  const directory = isSuper() ? [...agDir].map(([code, name]) => [code, {code, name}]) : [];
  return [...new Map([...directory, ...portal]).values()]
    .sort((a, b) => String(a.code).localeCompare(String(b.code), 'ko', { numeric: true }));
}

function rankAgencyMatches(opts, query) {
  const key = query.trim().toLowerCase(), name = rkNorm(query);
  const score = a => {
    const code = String(a.code).toLowerCase(), label = rkNorm(a.name);
    if (code === key) return 0;
    if (name && label === name) return 1;
    if (code.startsWith(key) || (name && label.startsWith(name))) return 2;
    if (code.includes(key) || (name && label.includes(name))) return 3;
    return 4;
  };
  return opts.map(a => ({a, score:score(a)})).filter(x => x.score < 4)
    .sort((a,b) => a.score - b.score).map(x => x.a);
}

function bindRankAgencySearch(box, redraw) {
  const input = box.querySelector('[data-rkagq]');
  if (!input) return;
  const opts = rankAgencyOptions();
  const results = box.querySelector('[data-rkchoices]');
  const preview = box.querySelector('[data-rkpreview]');
  const cancel = box.querySelector('[data-rkcancel]');
  const choose = a => {
    st.rkAg = a.code;
    redraw();
    box.querySelector('[data-rkselected]')?.focus({preventScroll:true});
  };
  const update = () => {
    const active = !!input.value.trim();
    preview.hidden = active;
    cancel.hidden = results.hidden = !active;
    if (!active) { results.replaceChildren(); return; }
    const matches = rankAgencyMatches(opts, input.value);
    results.innerHTML = `<small role="status">${matches.length ? matches.length + '곳 · 대리점을 선택하세요' : '검색 결과가 없습니다'}</small>` +
      matches.map(a => `<button type="button" data-rkchoice="${esc(a.code)}"><span>${esc(a.name)}</span><b>${esc(a.code)}</b></button>`).join('');
    results.scrollTop = 0;
  };
  const clear = () => { input.value = ''; update(); input.focus(); };
  liveSearch(input, update);
  cancel.addEventListener('click', clear);
  results.addEventListener('click', e => {
    const button = e.target.closest('[data-rkchoice]');
    const hit = button && opts.find(a => String(a.code) === button.dataset.rkchoice);
    if (hit) choose(hit);
  });
  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); clear(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); results.querySelector('button')?.focus(); }
    if (e.key !== 'Enter' || !input.value.trim()) return;
    e.preventDefault();
    const hits = rankAgencyMatches(opts, input.value);
    if (hits.length === 1 || (hits.length && String(hits[0].code).toLowerCase() === input.value.trim().toLowerCase())) choose(hits[0]);
    else results.querySelector('button')?.focus();
  });
  results.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); clear(); }
    if (!['ArrowUp','ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') e.target.nextElementSibling?.focus();
    else if (e.target.previousElementSibling?.matches('button')) e.target.previousElementSibling.focus();
    else input.focus();
  });
}

function rankCard(snap) {
  if (!snap) return `<div class="card rk"><div class="rk-head"><h3>네이버 커넥트 설치 순위</h3></div>
    <p class="rk-empty">아직 순위 데이터가 없습니다.</p>${isSuper() ? '<button class="btn small" data-rkpaste>설치 현황 붙여넣기</button>' : ''}</div>`;
  const view = st.rkView || 'hq';
  if (view === 'hq' && st.rkMode === 'income') st.rkMode = 't';   // 예상 수익 탭은 대리점 미리보기에만
  const mode = st.rkMode || 't', income = mode === 'income';
  const list = rkRank(snap.rows, income ? 't' : mode);
  // 총관리자: 전사 코드표 전체(625곳)에서 고름 · 본사 담당자: 포털 대리점
  const opts = rankAgencyOptions();
  const rkNameOf = (code) => { const m = rankMap.get(code); if (m) return m; const a = opts.find((x) => x.code === code); return a ? (list.find((r) => rkNorm(r.n) === rkNorm(a.name)) || {}).n : null; };
  const found = (code) => { const nm = rkNameOf(code); return nm ? list.findIndex((r) => r.n === nm) : -1; };
  if (!opts.some(a => a.code === st.rkAg)) st.rkAg = (opts.find((a) => found(a.code) >= 0) || opts[0] || {}).code;
  const ag = opts.find((x) => x.code === st.rkAg), mi = found(st.rkAg), me = list[mi];
  const n = list.length, d = snap.base_date.slice(5).replace('-', '.');
  const medal = (r) => (r === 1 ? '🥇' : r === 2 ? '🥈' : r === 3 ? '🥉' : `${r}위`);
  const mask = '<span class="rk-mask">●●●●● 대리점</span>';
  // 보여줄 줄: 1~3위 + (우리 앞·뒤 1곳) — 우리가 상위권이면 1~5위
  let idx = mi >= 0 && mi <= 3 ? [0, 1, 2, 3, 4] : [0, 1, 2, ...(mi >= 0 ? [mi - 1, mi, mi + 1] : [])];
  idx = [...new Set(idx)].filter((i) => i >= 0 && i < n);
  let html = '', last = -1;
  for (const i of idx) {
    if (last >= 0 && i > last + 1) html += '<li class="rk-gap">⋯</li>';
    const r = list[i], mine = i === mi;
    html += `<li class="${mine ? 'me' : ''}"><span class="rk-r">${medal(r.rank)}</span>${mine ? `<span class="rk-nm">${esc(r.n)}</span><b>${r.v.toLocaleString()}대</b>` : mask}</li>`;
    last = i;
  }
  const top = me ? Math.max(1, Math.ceil((me.rank / n) * 100)) : null;
  const viewSeg = `<div class="rk-seg rk-view">${[['hq', '본사 보기'], ['ag', '대리점 미리보기']].map(([k, l]) => `<button type="button" data-rkv="${k}" class="${view === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const modeSeg = `<div class="rk-seg">${[...RK_MODES, ...(view === 'ag' ? [['income', '예상 수익']] : [])].map(([k, l]) => `<button type="button" data-rk="${k}" class="${mode === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  if (view === 'hq') {   // 본사: 이름·수량 모두 공개, 우리 포털 대리점은 코드 표시
    // 순위표 이름 → 대리점코드 (전사 매핑 + 포털 대리점 이름 일치)
    const codeOf = new Map([...rankMap].map(([c, nm]) => [rkNorm(nm), c]));
    agencies.forEach((a) => { const k = rkNorm(rkNameOf(a.code) || a.name); if (!codeOf.has(k)) codeOf.set(k, a.code); });
    const codesOf = new Map(); rankMap.forEach((nm, c) => { const k = rkNorm(nm); codesOf.set(k, [...(codesOf.get(k) || []), c]); });   // 합친 이름은 코드 여러 개
    const portal0 = myManagedCodes(), portal = { has: (c) => !!c && [c, ...(codesOf.get(rkNorm(rankMap.get(c) || '')) || [])].some((x) => portal0.has(x)) };   // 음영: 내가 관리하는 대리점
    const ours = list.filter((r) => portal.has(codeOf.get(rkNorm(r.n))));
    const q = rkNorm(st.rkQ || '');
    const qc = String(st.rkQ || '').trim().toLowerCase();
    const hit = (r) => rkNorm(r.n).includes(q) || (codesOf.get(rkNorm(r.n)) || [codeOf.get(rkNorm(r.n))])
      .some(c => c && String(c).toLowerCase().includes(qc));
    const dayN = list.filter((r) => r.v > 0).length;
    const rowsHq = (q ? list.filter(hit) : mode === 'd' ? list.filter((r) => r.v > 0).slice(0, st.rkAll ? 1e4 : 10) : st.rkAll ? list : list.slice(0, 6)).map((r) => { const c = codeOf.get(rkNorm(r.n));
      return `<li class="${portal.has(c) ? 'ours' : ''}"><span class="rk-r">${medal(r.rank)}</span><span class="rk-nm">${esc(r.n)}</span>${c ? `<em class="rk-code${portal.has(c) ? '' : ' dim'}" title="${esc((codesOf.get(rkNorm(r.n)) || [c]).map((x) => agDir.get(x) || x).join(' + '))}">${esc((codesOf.get(rkNorm(r.n)) || [c]).join('·'))}</em>` : '<em class="rk-code none" title="코드 매핑 필요">?</em>'}<b>${r.v.toLocaleString()}</b></li>`; }).join('');
    return `<div class="card rk">
      <div class="rk-head"><h3>네이버 커넥트 설치 순위</h3><span class="rk-date">${esc(d)} 기준 · ${n.toLocaleString()}곳</span></div>
      <div class="rk-ctl">${modeSeg}${viewSeg}</div>
      <input type="search" class="rk-q" placeholder="대리점명·코드 찾기" value="${esc(st.rkQ || '')}">
      <p class="rk-ours">${mode === 'd' ? `${esc(d)} 하루 설치 <b>${list.reduce((a, r) => a + r.v, 0).toLocaleString()}대</b> · 설치한 대리점 <b>${dayN}곳</b>${ours.filter((r) => r.v > 0).length ? ` · 내 담당 <b>${ours.filter((r) => r.v > 0).length}곳</b>` : ''}` : `내 담당 대리점 <b>${ours.length}곳</b>${ours[0] ? ` · 최고 <b>${ours[0].rank}위</b> ${esc(ours[0].n)}` : ''}`} <span class="muted">(음영 = 내 담당)</span></p>
      <ol class="rk-list hq${st.rkAll || q ? ' all' : ''}">${rowsHq || '<li class="rk-gap">찾는 대리점이 없습니다</li>'}</ol>
      <div class="rk-foot"><button type="button" class="link" data-rkall>${st.rkAll ? '접기' : mode === 'd' ? `설치한 ${dayN}곳 모두 보기` : `전체 ${n.toLocaleString()}곳 보기`}</button>${isSuper() ? `<button type="button" class="link" data-rkmap>코드 매핑 ${list.filter((r) => codeOf.has(rkNorm(r.n))).length}/${n}곳</button><button type="button" class="link" data-rkpaste>갱신</button>` : ''}</div></div>`;
  }
  return `<div class="card rk">
    <div class="rk-head"><h3>네이버 커넥트 설치 순위</h3><span class="rk-date">${esc(d)} 기준</span></div>
    <div class="rk-ctl">${modeSeg}${viewSeg}</div>
    <div class="rk-search">
      <input type="search" data-rkagq aria-label="미리보기 대리점 검색" placeholder="대리점명 또는 코드 일부 입력" autocomplete="off">
      <button type="button" data-rkcancel hidden>취소</button>
    </div>
    <div data-rkchoices hidden></div>
    <div data-rkpreview>
    <div data-rkselected tabindex="-1">선택한 대리점 <strong>${ag ? esc(ag.name) + ' (' + esc(ag.code) + ')' : '없음'}</strong></div>
    ${income ? incomeCard(rankPolicy, rankPreviewIncome(snap, me, st.rkAg)) : `    ${me ? `<div class="rk-me"><div class="rk-big">${me.rank}<small>위</small></div><div><div class="rk-who">${esc(ag?.name || me.n)}</div>
      <div class="rk-sub">${mode === 'd' ? esc(d) : rkLbl(mode)} <b>${me.v.toLocaleString()}대</b>${mode === 'd' && !me.v ? ' · 설치 없음' : ` · 상위 ${top}%`} · 전체 ${n.toLocaleString()}곳</div>
      <div class="rk-sub2">누적 ${me.t.toLocaleString()}대 · 이번 달 +${me.m.toLocaleString()}대 · 어제 +${me.d.toLocaleString()}대</div>
      ${(() => { const up = list.filter((x) => x.v > me.v).map((x) => x.v); return up.length ? `<div class="rk-next">한 계단 위까지 <b>${(Math.min(...up) - me.v).toLocaleString()}대</b></div>` : '<div class="rk-next">1위입니다!</div>'; })()}</div></div>`
      : `<p class="rk-empty">설치 현황에서 '${esc(ag?.name || '')}'을(를) 찾지 못했습니다. 대리점명이 다르게 적혀 있을 수 있습니다.</p>`}
    <ol class="rk-list">${html}</ol>`}
    <div class="rk-foot"><span>${income ? '대리점에게 보이는 예상 수익 화면입니다' : '대리점에게는 본인 순위만 보임 (이름은 가림)'}</span>${isSuper() ? '<button type="button" class="link" data-rkpaste>갱신</button>' : ''}</div></div></div>`;
}
// 검색창은 그대로 두고 결과 부분만 바꿔 끼움 — 한글 입력(조합) 중에 입력칸을 다시 그리면 글자가 깨져 검색이 안 됨
// 한글 입력 안전 검색: 글자를 조합하는 동안에는 화면을 건드리지 않고, 한 글자가 완성될 때마다 검색
// (조합 중 화면을 바꾸면 'ㅈㅜㅈㅓㅁ'처럼 자모가 풀어짐 — 사이트의 모든 즉시 검색칸은 이것을 씀)
function liveSearch(inp, fn) {
  if (!inp) return;
  inp._ls = fn;   // 같은 칸에 다시 연결하면 처리 함수만 바꿈 (이벤트 중복 방지)
  if (inp._lsOn) return; inp._lsOn = true;
  let comp = false;
  inp.addEventListener('compositionstart', () => { comp = true; });
  inp.addEventListener('compositionend', (e) => { comp = false; inp._ls(e); });
  inp.addEventListener('input', (e) => { if (comp || e.isComposing) return; inp._ls(e); });
}
function swapParts(box, html, sels) {
  const t = document.createElement('div'); t.innerHTML = html;
  for (const sel of sels) { const a = box.querySelector(sel), b = t.querySelector(sel); if (a && b) a.replaceWith(b); }
}
function bindRank(root) {
  const box = root.querySelector('#rkBox'); if (!box) return;
  const redraw = () => { box.innerHTML = rankCard(rankSnap); bindRank(root); };
  box.querySelectorAll('[data-rk]').forEach((b) => b.onclick = () => {
    const query = box.querySelector('[data-rkagq]')?.value;
    st.rkMode = b.dataset.rk;
    redraw();
    const search = box.querySelector('[data-rkagq]');
    if (query && search) { search.value = query; search.dispatchEvent(new Event('input')); }
  });
  box.querySelectorAll('[data-rkv]').forEach((b) => b.onclick = () => { st.rkView = b.dataset.rkv; redraw(); });
  box.querySelectorAll('[data-rkall]').forEach((b) => b.onclick = () => { st.rkAll = !st.rkAll; redraw(); });
  const q = box.querySelector('.rk-q');
  if (q) liveSearch(q, () => {
    st.rkQ = q.value;
    swapParts(box, rankCard(rankSnap), ['.rk-ours', '.rk-list', '.rk-foot']);
    bindRank(root);   // 바뀐 부분의 버튼 다시 연결 (검색창은 그대로)
  });
  bindRankAgencySearch(box, redraw);
  box.querySelectorAll('[data-rkmap]').forEach((b) => b.onclick = () => rankMapDialog(redraw));
  box.querySelectorAll('[data-rkpaste]').forEach((b) => b.onclick = () => modal('커넥트 설치 현황 갱신',
    `<p class="hint">매일 받는 <b>[KICC] 밴대리점 설치현황</b> 메일 내용을 처음부터 끝까지 복사해 그대로 붙여넣으세요. '누적설치 전체' 표를 읽어 기준일별로 저장합니다(같은 날짜는 덮어씀).</p>
     <label class="field"><textarea name="raw" rows="10" required placeholder="[KICC] 밴대리점 설치현황 2026-11-27 …"></textarea></label>`,
    async (v) => {
      const p = rkParse(v.raw);
      const { error } = await sb.from('connect_ranks').upsert(p, { onConflict: 'base_date' });
      if (error) throw error;
      rankSnap = (await sb.from('connect_ranks').select('*').order('base_date', { ascending: false }).limit(1).maybeSingle()).data;
      toast(`${p.base_date} 기준 ${p.rows.length}개 대리점 저장됨`); redraw();
    }, '저장', true));
}

// 홈 '새 소식'에서 본 항목 기억 (이 브라우저 기준)
const seenKeyOf = () => `portal_seen_${me?.id || ''}`;
function seenSet() { try { return new Set(JSON.parse(safeLS.get(seenKeyOf()) || '[]')); } catch { return new Set(); } }
function markSeen(keys) {
  const s = seenSet(); keys.forEach((k) => s.add(k));
  safeLS.set(seenKeyOf(), JSON.stringify([...s].slice(-400)));
}
// 홈 맨 위: 최근 업계 뉴스 — 한 줄로 오른쪽→왼쪽 계속 흐름(전광판). 누르면 상세 창(요약·원문 보기)
const newsAgo = (t) => { if (!t) return ''; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 60 ? `${Math.max(1, m)}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
const newsUrl = (u) => (/^https?:\/\//i.test(u) ? u : '#');
// 최근 수집분에서 같은 링크, 제목 변형, 다른 매체의 유사 보도를 제외한다.
function recentIndustryNews(rows) {
  const clean = text => String(text || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
  const pairs = text => new Set(Array.from(text.slice(1), (_,i) => text.slice(i,i+2)));
  const overlap = (a,b) => {
    let count = 0;
    for (const key of a) if (b.has(key)) count++;
    return 2 * count / (a.size + b.size || 1);
  };
  const urlKey = link => {
    try {
      const u = new URL(link);
      if (!['https:', 'http:'].includes(u.protocol)) return '';
      for (const k of [...u.searchParams.keys()]) {
        if (/^(utm_.*|fbclid|gclid|ref|from|trackingCode)$/i.test(k)) u.searchParams.delete(k);
      }
      u.searchParams.sort();
      return u.host.replace(/^(www|m)\./,'') + u.pathname.replace(/\/$/,'') + u.search;
    } catch { return ''; }
  };
  const picked = [];
  const time = row => Date.parse(row.pub_at || row.day) || 0;
  for (const row of [...rows].sort((a,b) => time(b)-time(a))) {
    const url = urlKey(row.link), title = clean(row.title);
    if (!url || !title) continue;
    const words = pairs(title), summary = pairs(clean(row.summary));
    const body = title + ' ' + clean(row.summary);
    const phrases = new Set(Array.from(body.slice(2), (_, i) => body.slice(i,i+3)));
    const figures = new Set(title.match(/\d{3,}/g) || []);
    const duplicate = picked.some(p => {
      if (p.url === url || p.title === title) return true;
      const similarity = overlap(words,p.words);
      if (similarity >= 0.64) return true;
      if (similarity >= 0.32 && [...figures].filter(f => p.figures.has(f)).length >= 2) return true;
      if (similarity >= 0.12 && [...phrases].filter(key => p.phrases.has(key)).length >= 18) return true;
      return summary.size >= 24 && p.summary.size >= 24 &&
        overlap(summary,p.summary) >= (similarity >= 0.28 ? 0.52 : 0.78);
    });
    if (!duplicate) picked.push({row,url,title,words,summary,phrases,figures});
    if (picked.length === 10) break;
  }
  return picked.map(p => p.row);
}
function newsTicker(list) {
  if (!list.length) return '';
  const run = list.map((n, i) => `<button type="button" class="nt-item" data-ni="${i}"><b>${esc(n.title)}</b><small>${esc(n.source || '')}</small></button>`).join('<span class="nt-sep" aria-hidden="true"></span>');
  // 같은 줄을 두 번 이어 붙여 끊김 없이 흐르게 (두 번째 줄은 화면 읽기 프로그램에서 숨김)
  return `<section class="h-ticker" aria-label="최근 업계 뉴스"><button type="button" class="nt-tag" data-ni="0">업계 뉴스</button>
    <div class="nt-view"><div class="nt-run">${run}<span class="nt-sep" aria-hidden="true"></span><span class="nt-dup" aria-hidden="true">${run}<span class="nt-sep"></span></span></div></div></section>`;
}
function newsDetail(list, at = 0) {
  const w = modal(`최근 업계 뉴스 ${list.length}건`, `<ol class="nd-list">${list.map((n, i) => `<li class="${i === at ? 'on' : ''}">
      <b>${esc(n.title)}</b><small>${esc(n.source || '')}${n.source && n.pub_at ? ' · ' : ''}${esc(newsAgo(n.pub_at))}</small>
      ${n.summary ? `<p>${esc(n.summary)}</p>` : ''}<a class="btn small" href="${esc(newsUrl(n.link))}" target="_blank" rel="noopener noreferrer">원문 보기 ›</a></li>`).join('')}</ol>
    <p class="hint">네이버 뉴스 검색으로 매일 아침 자동으로 골라 보여 드립니다. 기사 내용은 각 언론사에 있습니다.</p>`, async () => {}, '닫기');
  w.querySelector('[data-x]')?.remove();
  setTimeout(() => w.querySelector('.nd-list li.on')?.scrollIntoView({ block: 'nearest' }), 0);
}
function bindNewsTicker(root, list) {
  const box = root.querySelector('.h-ticker'); if (!box) return;
  box.querySelectorAll('[data-ni]').forEach((b) => { b.onclick = () => newsDetail(list, +b.dataset.ni); });
  const runEl = box.querySelector('.nt-run');
  // 속도: 초당 약 45px — 글 길이와 상관없이 같은 빠르기
  requestAnimationFrame(() => { const w = runEl.scrollWidth / 2; runEl.style.animationDuration = `${Math.max(12, Math.round(w / 45))}s`; box.classList.add('go'); });
}

async function viewHome(main, { pendingCnt }) {
  const admin = isAdmin();
  // 화면에 필요한 조회를 모두 한꺼번에(병렬) — 순서대로 기다리지 않음
  const z = Promise.resolve({ data: null });
  const agencySide = !isProspect() && me.agency_code;
  const [rk, mp, dr, myRk, pins, recent, pages, cats, mine, mmR, faqR, featR, nvR, P, newsR] = await Promise.all([
    // 네이버 커넥트 설치 순위 — 본사는 전체(갱신·코드 매핑은 총관리자만), 대리점은 자기 순위만
    admin ? sb.from('connect_ranks').select('base_date,rows,total,uploaded_by,uploaded_at').order('base_date', { ascending: false }).limit(1).maybeSingle() : z,
    admin ? sb.from('connect_rank_map').select('agency_code,rank_name,auto') : z,
    admin ? sb.from('agency_directory').select('code,name') : z,
    !admin && agencySide ? sb.rpc('my_connect_rank') : z,
    sb.from('notices').select('id,title,body,created_at,pinned,pin_until').eq('pinned', true).order('created_at', { ascending: false }).limit(10),
    sb.from('notices').select('id,title,pinned,pin_until,created_at').order('created_at', { ascending: false }).limit(6),
    sb.from('lib_pages').select('id,title,icon,category_id,created_at,updated_at,summary,body,featured').order('updated_at', { ascending: false }).limit(12),
    sb.from('lib_categories').select('id,name,icon,parent_id,sort').order('sort').order('id'),
    admin
      ? sb.from('posts').select('id',{count:'exact',head:true}).eq('kind','question').in('question_state',Q_ACTIVE)
      : sb.from('posts').select('id,title,kind,last_activity').eq('agency_code', me.agency_code).order('last_activity', { ascending: false }).limit(4),
    isOwner() ? sb.rpc('my_members') : z,
    sb.from('faqs').select('id,question,category').order('featured', { ascending: false }).order('views', { ascending: false }).limit(5),
    sb.from('lib_pages').select('id,title,icon,category_id,updated_at,created_at,summary,body').eq('featured', true).order('sort').order('updated_at', { ascending: false }).limit(6),
    menuOn('library') ? sb.from('naver_features').select('id,kind,title,body,version,released,created_at,auto').in('kind', ['update', 'notice']).order('released', { ascending: false, nullsFirst: false }).limit(6) : z,
    loadPolicy(!!agencySide && !admin),
    // 최근 업계 뉴스 (v46, 매일 아침 자동 수집) — 공개 뉴스라 모두 같은 내용
    sb.from('industry_news').select('day,rank,title,link,source,pub_at,summary').order('day', { ascending: false }).order('rank').limit(60),
  ]);
  const news = recentIndustryNews(newsR.data || []);
  let rkOn = false;
  if (admin) {
    rkOn = !rk.error; rankSnap = rk.data || null;
    rankMap = new Map((mp.data || []).map((x) => [x.agency_code, x.rank_name]));
    rankAuto = new Set((mp.data || []).filter((x) => x.auto).map((x) => x.agency_code));
    agDir = new Map((dr.data || []).map((x) => [x.code, x.name]));
  } else if (agencySide) rkOn = true;
  for (const r of [pins, recent, pages, cats, mine]) if (r.error) throw r.error;
  pins.data = pins.data.filter(pinActive).slice(0, 3);
  const ownerPending = (mmR.data || []).filter((m) => m.status === 'pending').length;
  const topFaq = faqR.data, feat = featR.data, nvNews = nvR.data || [];
  const catName = (id) => { const c = cats.data.find((x) => x.id === id); return c ? c.name : ''; };
  const tops = cats.data.filter((c) => !c.parent_id);
  const now = new Date(); const wd = '일월화수목금토'[now.getDay()];
  const who = admin ? `${esc(me.contact_name || '본사')}님` : `${esc(agencyName(me.agency_code))} ${esc(me.contact_name || '')}님`;


  // ── 새 소식 피드 (최근 공지 · 새/수정 자료 · 네이버 커넥트 업데이트) — 안 본 것 강조
  const seen = seenSet();
  const DAY = 864e5, within = (d, n) => d && Date.now() - new Date(d).getTime() < n * DAY;
  const featIds = new Set((feat || []).map((p) => p.id));
  const feed = [
    ...(menuOn('notices') ? recent.data.filter((n) => within(n.created_at, 21)).map((n) => ({ k: 'n:' + n.id, type: 'notice', label: pinActive(n) ? '중요 공지' : '공지', title: n.title, sub: '', when: n.created_at, attr: `data-notice="${n.id}"` })) : []),
    ...(menuOn('library') ? pages.data.filter((p) => within(p.updated_at, 21)).map((p) => ({ k: 'p:' + p.id + ':' + p.updated_at.slice(0, 10), type: 'page', label: within(p.created_at, 21) ? '새 자료' : '자료 수정', title: p.title, sub: catName(p.category_id), when: p.updated_at, attr: `data-page="${p.id}"` })) : []),
    ...(nvNews || []).filter((r) => r.kind === 'update' ? within(r.released, 30) : r.auto && within(r.created_at, 30)).map((r) => ({ k: 'v:' + r.id, type: 'naver', label: r.kind === 'update' ? `커넥트 v${r.version}` : '네이버 공지', title: r.kind === 'update' ? `Npay connect ${r.version} 업데이트: ${plain(r.body, 40)}` : r.title, sub: '네이버 커넥트', when: r.released || r.created_at, attr: 'data-naver="1"' })),
  ].sort((a, b) => String(b.when).localeCompare(String(a.when)));
  const unseen = feed.filter((f) => !seen.has(f.k));
  const feedShow = [...unseen, ...feed.filter((f) => seen.has(f.k))].slice(0, 6);
  const feedHtml = !feed.length ? '' : `<section class="h-sec h-feed"><div class="h-box-head"><h3>새 소식 ${unseen.length ? `<span class="h-unseen">안 본 소식 ${unseen.length}</span>` : '<span class="h-allseen">모두 확인했어요</span>'}</h3>
      ${unseen.length ? '<button class="link" data-seenall>모두 읽음으로</button>' : ''}</div>
    <div class="h-feed-list">${feedShow.map((f) => `<button type="button" class="h-fi ${f.type} ${seen.has(f.k) ? 'seen' : ''}" ${f.attr} data-seen="${esc(f.k)}">
        <span class="h-fi-tag">${f.type === 'naver' ? '<i>N</i>' : ''}${esc(f.label)}</span>
        <span class="h-fi-t">${esc(f.title)}</span>
        <span class="h-fi-m">${f.sub ? esc(f.sub) + ' · ' : ''}${ago(f.when)}</span>
        <span class="h-fi-go">${seen.has(f.k) ? '' : '<span class="h-fi-dot"></span>'}›</span></button>`).join('')}</div></section>`;
  const featHtml = !(feat?.length && menuOn('library')) ? '' : `<section class="h-sec h-must"><div class="h-box-head"><h3>꼭 보세요 <small class="muted">본사가 고른 필수 자료</small></h3><button class="link" data-go="library">자료실 전체 ›</button></div>
    <div class="h-must-grid">${feat.map((p) => `<button type="button" class="h-mc" data-page="${p.id}" data-seen="p:${p.id}:${String(p.updated_at).slice(0, 10)}">
        <span class="h-mc-top"><span class="h-mc-cat">${esc(catName(p.category_id))}</span>${daysAgo(p.updated_at) < 7 ? '<span class="new">NEW</span>' : ''}</span>
        <span class="h-mc-t">${esc(p.title)}</span>
        <span class="h-mc-s">${esc(p.summary || plain(p.body, 70)) || '&nbsp;'}</span>
        <span class="h-mc-go">자세히 보기 →</span></button>`).join('')}</div></section>`;

  let side = '';
  if (admin) {
    const waiting = mine.count || 0;
    side = `<div class="h-stats">
      <button class="h-stat" data-go="inbox"><b>${waiting}</b><span>답변 필요 문의</span></button>
      <button class="h-stat" data-go="users"><b>${pendingCnt}</b><span>가입 승인 대기</span></button>
      <button class="h-stat" data-go="${isSuper() ? 'agencies' : 'board'}"><b>${agencies.length}</b><span>${isSuper() ? '등록 대리점' : '담당 대리점'}</span></button></div>`;

  } else {
    const reads = await readMap(mine.data.map((p) => p.id));
    const unread = mine.data.filter((p) => !reads.mine[p.id] || new Date(reads.mine[p.id]) < new Date(p.last_activity));
    side = !menuOn('board') ? '' : `<div class="card h-box"><div class="h-box-head"><h3>1:1 문의</h3><button class="link" data-go="board">전체 보기 ›</button></div>
      ${mine.data.length ? mine.data.map((p) => `<div class="h-row" data-post="${p.id}"><span class="badge ${p.kind}">${KIND[p.kind]}</span>
        <span class="h-t">${unread.includes(p) ? '<span class="dot"></span>' : ''}${esc(p.title)}</span><span class="h-d">${ago(p.last_activity)}</span></div>`).join('')
        : '<div class="h-empty">담당자와 주고받은 글이 여기에 표시됩니다.</div>'}
      <button class="btn block-sm" data-ask style="margin-top:10px">담당자에게 문의하기</button></div>`;
  }

  main.innerHTML = `${newsTicker(news)}
    <section class="h-hero"><div><div class="h-date">${now.getMonth() + 1}월 ${now.getDate()}일 (${wd})</div>
      <h2>안녕하세요, ${who}</h2><p>${admin ? '오늘 대리점에 전할 소식과 자료를 확인하세요.' : '새 소식과 자료를 확인하세요.'}</p></div>
      ${isSuper() ? '<div class="h-hero-btns"><button class="btn primary" data-new="notice">＋ 공지 작성</button><button class="btn" data-new="page">＋ 자료 등록</button></div>' : ''}
    </section>

    ${P || rkOn ? `<div class="h-polrow${rkOn ? ' two' : ''}">
    ${P ? `<section class="h-sec h-policy"><div class="h-box-head"><h3>${esc(P.title)} <small class="muted">${esc(P.period)}</small></h3>
      <span class="h-pol-acts">${isSuper() ? '<button class="link" data-poledit>편집</button>' : ''}<button class="link" data-polopen>수익 계산해 보기 ›</button></span></div>${policyCardsHtml(P, true)}</section>` : ''}
    ${rkOn ? `<section class="h-sec h-rank" id="rkBox">${isAdmin() ? rankCard(rankSnap) : myRankCard(myRk.data, myRk.error)}</section>` : ''}</div>` : ''}

    ${isOwner() && ownerPending && menuOn('myagency') ? `<button class="h-alert" data-go="myagency"><span class="t">직원 가입 신청 <b>${ownerPending}건</b>이 승인을 기다리고 있습니다</span><span class="go">확인하기 ›</span></button>` : ''}
    ${pins.data.length && menuOn('notices') ? `<section class="h-pins">${pins.data.map((n) => `<article class="h-pin" data-notice="${n.id}">
      <span class="h-pin-tag">중요 공지</span><h3>${esc(n.title)}${isNew(n.created_at) ? ' <span class="new">N</span>' : ''}</h3>
      <p>${esc(plain(n.body, 110)) || '&nbsp;'}</p><span class="h-pin-more">자세히 보기 ›</span></article>`).join('')}</section>` : ''}

    <div class="h-grid${menuOn('notices') && side ? '' : ' one'}">
      ${!menuOn('notices') ? '' : `<div class="card h-box"><div class="h-box-head"><h3>최근 공지</h3><button class="link" data-go="notices">전체 보기 ›</button></div>
        ${recent.data.length ? recent.data.map((n) => `<div class="h-row" data-notice="${n.id}">
          ${pinActive(n) ? '<span class="badge notice">중요</span>' : '<span class="badge gray">공지</span>'}
          <span class="h-t">${esc(n.title)}${isNew(n.created_at) ? ' <span class="new">N</span>' : ''}</span><span class="h-d">${ago(n.created_at)}</span></div>`).join('')
          : '<div class="h-empty">등록된 공지가 없습니다.</div>'}</div>`}
      ${admin ? `<div>${side}</div>` : side}
    </div>

    ${featHtml}

    ${topFaq?.length && menuOn('faq') ? `<section class="h-sec"><div class="h-box-head"><h3>자주 묻는 질문</h3><button class="link" data-go="faq">FAQ 전체 ›</button></div>
      <div class="card h-faq">${topFaq.map((f) => `<button class="h-faq-q" data-faq="${f.id}"><span class="qmark sm">Q</span><span>${esc(f.question)}</span><span class="h-faq-c">${esc(f.category)}</span></button>`).join('')}</div></section>` : ''}

    ${feedHtml}

    ${!menuOn('library') ? '' : `<section class="h-sec"><div class="h-box-head"><h3>자료실 바로가기</h3></div>
      <div class="h-cats">${tops.map((c, i) => `<button class="h-cat" data-cat="${c.id}">${numBadge(i + 1)}${esc(c.name)}</button>`).join('')}</div></section>`}`;
  bindNewsTicker(main, news);

  const go = (patch) => { resetView(); Object.assign(st, { q: '', filter: 'all', libCat: null, libPage: null, libQ: '' }, patch); window.scrollTo(0, 0); render(); };
  if (admin) { rankPolicy = P; bindRank(main); }
  else if (agencySide) bindMyRank(main, myRk.data, P, myRk.error);
  main.querySelector('[data-poledit]')?.addEventListener('click', () => editPolicy(P));
  main.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => go({ tab: b.dataset.go }));
  main.querySelectorAll('[data-notice]').forEach((b) => b.onclick = () => go({ tab: 'notices', noticeId: Number(b.dataset.notice) }));
  main.querySelectorAll('[data-faq]').forEach((b) => b.onclick = () => go({ tab: 'faq', faqOpen: Number(b.dataset.faq) }));
  main.querySelectorAll('[data-page]').forEach((b) => b.onclick = () => go({ tab: 'library', libPage: Number(b.dataset.page) }));
  main.querySelectorAll('[data-cat]').forEach((b) => b.onclick = () => go({ tab: 'library', libCat: Number(b.dataset.cat) }));
  main.querySelectorAll('[data-post]').forEach((b) => b.onclick = () => go({ tab: 'board', postId: Number(b.dataset.post) }));
  const ask = main.querySelector('[data-ask]'); if (ask) ask.onclick = () => go({ tab: 'board', compose: true });
  main.querySelectorAll('[data-seen]').forEach((b) => b.addEventListener('click', () => markSeen([b.dataset.seen]), true));
  main.querySelectorAll('[data-naver]').forEach((b) => b.onclick = () => go({ tab: 'library', libCat: 'naver', nvTab: 'update', nvQ: '' }));
  const sa = main.querySelector('[data-seenall]'); if (sa) sa.onclick = () => { markSeen(feed.map((f) => f.k)); viewHome(main, { pendingCnt }); };
  if (P) {
    bindPolicy(main.querySelector('.h-policy'), P);
    main.querySelector('[data-polopen]').onclick = () => showPolicy(P);
    if (!admin && !policySeen(P)) showPolicyAuto(P);   // 대리점: 로그인 후 첫 화면에서 (오늘 하루 보지 않기 전까지)
  }
  main.querySelectorAll('[data-new]').forEach((b) => b.onclick = () => {
    if (b.dataset.new === 'notice') return go({ tab: 'notices', noticeEdit: 'new' });
    const first = tops[0]; if (!first) return go({ tab: 'library' });
    go({ tab: 'library', libEdit: { page: 'new', cat: first.id } });
  });
}


// =====================================================================
//  FAQ (자주 묻는 질문) — 고객센터형: 검색 · 분류 탭 · 펼침 목록 · 문의 유도
// =====================================================================
const FAQ_CATS = ['가맹점 등록·변경', '단말기·설치', '코드 이관', 'EasyPOS·서비스', '포털 이용', '기타'];
const faqViewed = new Set();
const hl = (text, q) => {
  const t = esc(text); if (!q) return t;
  const words = q.split(/\s+/).filter((w) => w.length > 0).map((w) => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length ? t.replace(new RegExp(`(${words.join('|')})`, 'gi'), '<mark>$1</mark>') : t;
};
const faqMatch = (f, q) => !q || q.split(/\s+/).filter(Boolean).every((w) => (f.question + ' ' + f.answer + ' ' + f.category).toLowerCase().includes(w.toLowerCase()));

async function loadFaqs() {
  const { data, error } = await sb.from('faqs').select('*').order('featured', { ascending: false }).order('sort').order('id');
  if (error) throw error; return data;
}

async function viewFaq(main) {
  const all = await loadFaqs();
  const cats = [...new Set([...FAQ_CATS, ...all.map((f) => f.category)])].filter((c) => c === '기타' || all.some((f) => f.category === c) || isAdmin());
  const q = st.faqQ;
  const list = all.filter((f) => (st.faqCat === '전체' || f.category === st.faqCat) && faqMatch(f, q));
  const popular = [...all].sort((a, b) => (b.featured - a.featured) || (b.views - a.views)).slice(0, 4);
  const count = (c) => all.filter((f) => (c === '전체' || f.category === c) && faqMatch(f, q)).length;

  main.innerHTML = `
    <section class="faq-hero">
      <h2>무엇을 도와드릴까요?</h2>
      <p>자주 묻는 질문에서 먼저 찾아보세요. 해결되지 않으면 1:1 문의를 남겨 주세요.</p>
      <form class="faq-search" id="fs"><input type="search" name="q" value="${esc(q)}" placeholder="궁금한 내용을 입력하세요 (예: 코드 이관, 단말기 교체)" autocomplete="off">
        <button class="btn primary">검색</button></form>
      ${popular.length && !q ? `<div class="faq-pop"><span>많이 찾는 질문</span>${popular.map((f) => `<button type="button" data-pop="${f.id}">${esc(f.question)}</button>`).join('')}</div>` : ''}
    </section>

    <div class="faq-bar">
      <div class="faq-tabs" role="tablist">${['전체', ...cats].map((c) => `<button role="tab" aria-selected="${st.faqCat === c}" class="${st.faqCat === c ? 'on' : ''}" data-fc="${esc(c)}">${esc(c)}<em>${count(c)}</em></button>`).join('')}</div>
      ${isSuper() ? '<button class="btn primary small" id="addFaq">＋ FAQ 추가</button>' : ''}
    </div>

    ${q ? `<p class="faq-result">"<b>${esc(q)}</b>" 검색 결과 ${list.length}건 <button class="link" id="clearQ">검색 지우기</button></p>` : ''}

    <div class="faq-list">${list.length ? list.map((f) => `
      <div class="faq-item ${st.faqOpen === f.id ? 'open' : ''}" data-fid="${f.id}">
        <button type="button" class="faq-q" aria-expanded="${st.faqOpen === f.id}">
          <span class="qmark">Q</span>
          <span class="faq-qt"><span class="faq-cat">${esc(f.category)}</span>${f.featured ? '<span class="faq-star"></span>' : ''}${hl(f.question, q)}</span>
          <span class="chev" aria-hidden="true"></span>
        </button>
        <div class="faq-a">${st.faqOpen === f.id ? faqAnswerHtml(f, q) : ''}</div>
      </div>`).join('')
      : `<div class="faq-empty">${all.length ? '찾는 질문이 없습니다. 다른 단어로 검색하거나 1:1 문의를 남겨 주세요.' : (isAdmin() ? '아직 FAQ가 없습니다. ＋ FAQ 추가로 첫 질문을 등록하세요.' : '아직 등록된 FAQ가 없습니다.')}</div>`}</div>

    ${!isAdmin() ? `<div class="faq-cta"><div><b>원하는 답을 찾지 못하셨나요?</b><span>담당자가 직접 확인하고 답변드립니다.</span></div>
      <button class="btn primary" id="ask">1:1 문의하기</button></div>` : ''}`;

  main.querySelector('#fs').onsubmit = (e) => { e.preventDefault(); st.faqQ = cleanQ(e.target.q.value); st.faqOpen = null; render(); };
  const cq = main.querySelector('#clearQ'); if (cq) cq.onclick = () => { st.faqQ = ''; render(); };
  main.querySelectorAll('[data-fc]').forEach((b) => b.onclick = () => { st.faqCat = b.dataset.fc; st.faqOpen = null; render(); });
  main.querySelectorAll('[data-pop]').forEach((b) => b.onclick = () => { openFaq(main, Number(b.dataset.pop), all, true); });
  main.querySelectorAll('.faq-q').forEach((b) => b.onclick = () => openFaq(main, Number(b.closest('.faq-item').dataset.fid), all));
  const ask = main.querySelector('#ask'); if (ask) ask.onclick = () => { resetView(); Object.assign(st, { tab: 'board', compose: true }); render(); };
  const add = main.querySelector('#addFaq'); if (add) add.onclick = () => faqDialog({ category: st.faqCat !== '전체' ? st.faqCat : '' });
  bindFaqAdmin(main, all);
  if (st.faqOpen) { const el = main.querySelector(`[data-fid="${st.faqOpen}"]`); if (el) { el.scrollIntoView({ block: 'center' }); countView(st.faqOpen); } }
}

function faqAnswerHtml(f, q) {
  return `<div class="faq-a-in"><span class="amark">A</span><div class="faq-body">
    <div class="md">${md(f.answer) || '<p class="muted">답변 준비 중입니다.</p>'}</div>
    <div class="faq-meta">최종 수정 ${fmt(f.updated_at).slice(0, 10)}${isSuper() ? ` · 조회 ${f.views}
      <span class="faq-admin"><button type="button" class="link" data-fedit="${f.id}">편집</button><button type="button" class="link danger" data-fdel="${f.id}">삭제</button></span>` : ''}</div>
  </div></div>`;
}
function countView(id) { if (faqViewed.has(id) || isAdmin()) return; faqViewed.add(id); sb.rpc('faq_view', { fid: id }).then(() => {}, () => {}); }

function openFaq(main, id, all, fromPop = false) {
  const item = main.querySelector(`[data-fid="${id}"]`);
  if (!item) { st.faqCat = '전체'; st.faqQ = ''; st.faqOpen = id; return render(); }
  const opening = !item.classList.contains('open');
  main.querySelectorAll('.faq-item.open').forEach((x) => { x.classList.remove('open'); x.querySelector('.faq-q').setAttribute('aria-expanded', 'false'); });
  st.faqOpen = opening ? id : null;
  if (opening) {
    const f = all.find((x) => x.id === id);
    item.querySelector('.faq-a').innerHTML = faqAnswerHtml(f, st.faqQ);
    item.classList.add('open'); item.querySelector('.faq-q').setAttribute('aria-expanded', 'true');
    bindFaqAdmin(item, all); countView(id);
    if (fromPop) item.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function bindFaqAdmin(root, all) {
  root.querySelectorAll('[data-fedit]').forEach((b) => b.onclick = () => faqDialog(all.find((f) => f.id === Number(b.dataset.fedit))));
  root.querySelectorAll('[data-fdel]').forEach((b) => b.onclick = async () => {
    if (!confirm('이 FAQ를 삭제할까요?')) return;
    const { error } = await sb.from('faqs').delete().eq('id', b.dataset.fdel); if (error) return fail(error);
    st.faqOpen = null; toast('삭제했습니다.'); render();
  });
}

function faqDialog(f = {}, fromPost = false) {
  const isEdit = !!f.id;
  const w = modal(isEdit ? 'FAQ 편집' : (fromPost ? '문의를 FAQ로 등록' : 'FAQ 추가'), `
    ${fromPost ? '<p class="hint">대리점 이름 없이 질문과 답변만 FAQ에 공개됩니다. 다듬어서 등록하세요.</p>' : ''}
    <div class="row2"><label class="field"><span>분류</span><input type="text" name="category" list="faqcats" required value="${esc(f.category || '')}" placeholder="분류 선택 또는 입력">
      <datalist id="faqcats">${FAQ_CATS.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></label>
      <label class="field"><span>순서 <small>(작을수록 위)</small></span><input type="text" name="sort" inputmode="numeric" value="${f.sort ?? ''}"></label></div>
    <label class="field"><span>질문</span><input type="text" name="question" required maxlength="200" value="${esc(f.question || '')}"></label>
    <div class="field"><span>답변</span>${mdEditor('answer', f.answer || '', 9)}</div>
    <label class="check"><input type="checkbox" name="featured" ${f.featured ? 'checked' : ''}> 많이 찾는 질문으로 고정 (FAQ·홈 상단)</label>`,
  async (v, form) => {
    const row = { category: v.category.trim() || '기타', question: v.question.trim(), answer: form.answer.value,
                  sort: parseInt(v.sort, 10) || 0, featured: form.featured.checked };
    let r;
    if (isEdit) r = await sb.from('faqs').update(row).eq('id', f.id);
    else { row.author_name = me.contact_name || me.email; r = await sb.from('faqs').insert(row).select('id').single(); }
    if (r.error) throw r.error;
    toast(isEdit ? '저장했습니다.' : 'FAQ를 등록했습니다.');
    if (fromPost) { resetView(); Object.assign(st, { tab: 'faq', faqCat: '전체', faqQ: '', faqOpen: r.data.id }); }
    else st.faqOpen = isEdit ? f.id : r.data.id;
    render();
  }, isEdit ? '저장' : '등록', true);
  bindMdEditors(w);
}

// 1:1 문의 작성 중 제목과 비슷한 FAQ 먼저 보여주기
function bindFaqSuggest(root) {
  const box = root.querySelector('#fsug'), input = root.querySelector('input[name=title]');
  if (!box || !input) return;
  let faqs = null, timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const words = input.value.trim().split(/\s+/).filter((w) => w.length >= 2);
      if (!words.length) { box.hidden = true; return; }
      if (!faqs) faqs = (await sb.from('faqs').select('id,question,category')).data || [];
      const scored = faqs.map((f) => ({ f, s: words.filter((w) => f.question.includes(w)).length })).filter((x) => x.s).sort((a, b) => b.s - a.s).slice(0, 3);
      if (!scored.length) { box.hidden = true; return; }
      box.hidden = false;
      box.innerHTML = `<b>먼저 확인해 보세요</b>${scored.map(({ f }) => `<button type="button" data-sf="${f.id}"><span class="qmark sm">Q</span>${esc(f.question)}</button>`).join('')}`;
      box.querySelectorAll('[data-sf]').forEach((b) => b.onclick = () => {
        if (!confirm('작성 중인 문의는 저장되지 않습니다. FAQ로 이동할까요?')) return;
        resetView(); Object.assign(st, { tab: 'faq', faqCat: '전체', faqQ: '', faqOpen: Number(b.dataset.sf) }); render();
      });
    }, 300);
  });
}


// =====================================================================
//  직원 관리 (대표자 전용, 옛 '우리 대리점'): 대리점 정보 · 직원 가입 승인 · 이용 중지
// =====================================================================
async function viewMyAgency(main) {
  const { data: members, error } = await sb.rpc('my_members'); if (error) throw error;
  const code = me.agency_code, name = agencyName(code);
  const pending = members.filter((m) => m.status === 'pending');
  const active = members.filter((m) => m.status === 'approved');
  const stopped = members.filter((m) => m.status === 'rejected');
  const invite = `[${cfg.SITE_TITLE}] ${name} 직원 가입 안내\n\n1. 사이트 접속: ${location.origin + location.pathname}\n2. [가입 신청] → 구분 '직원' 선택\n3. 대리점 코드 ${code} 입력\n4. 가입 후 대표자 승인이 나면 이용할 수 있습니다.`;
  const row = (m, actions) => `<tr data-m="${m.id}"><td><b>${esc(m.contact_name || '-')}</b>${m.is_me ? ' <span class="role-chip owner">나</span>' : ''}
      <div class="sub">${esc(m.email)}${m.phone ? ' · ' + esc(m.phone) : ''}</div></td>
    <td><span class="role-chip ${m.status === 'pending' ? (m.requested_role || 'staff') : m.agency_role}">${ROLE_LABEL[m.status === 'pending' ? (m.requested_role || 'staff') : m.agency_role]}${m.status === 'pending' ? ' 신청' : ''}</span></td>
    <td class="sub">${fmt(m.created_at).slice(0, 10)}</td><td style="text-align:right;white-space:nowrap">${actions}</td></tr>`;

  main.innerHTML = `
    <div class="bar"><h2>직원 관리</h2></div>
    <section class="ma-head card">
      <div><div class="ma-name">${esc(name)}</div><div class="ma-code">대리점 코드 <b>${esc(code)}</b></div></div>
      <div class="ma-stats"><div><b>${active.length}</b><span>이용 중</span></div><div><b>${pending.length}</b><span>승인 대기</span></div></div>
    </section>

    <section class="h-sec">
      <div class="h-box-head"><h3>직원 초대</h3></div>
      <div class="card ma-invite"><p>직원이 사이트에서 <b>가입 신청 → 구분 '직원' → 대리점 코드 ${esc(code)}</b>를 입력하면 아래 '승인 대기'에 나타납니다.</p>
        <button class="btn" id="copyInv">직원 가입 안내 문구 복사</button></div>
    </section>

    <section class="h-sec"><div class="h-box-head"><h3>승인 대기 ${pending.length ? `<span class="cnt-inline">${pending.length}</span>` : ''}</h3></div>
      <div class="card"><table class="tbl"><tbody>${pending.length ? pending.map((m) => row(m,
        `<button class="btn small primary" data-oa="approve">승인</button> <button class="btn small danger" data-oa="reject">거절</button>`)).join('')
        : '<tr><td><div class="empty small">대기 중인 가입 신청이 없습니다.</div></td></tr>'}</tbody></table></div>
      ${pending.some((m) => m.requested_role === 'owner') ? '<p class="hint" style="margin-top:8px">대표자로 신청한 계정을 승인하면 직원으로 등록됩니다. 대표자 변경은 본사 담당자에게 요청하세요.</p>' : ''}
    </section>

    <section class="h-sec"><div class="h-box-head"><h3>구성원 ${active.length}</h3></div>
      <div class="card"><table class="tbl"><tbody>${active.map((m) => row(m,
        m.is_me || m.agency_role === 'owner' ? '' : `<button class="btn small danger" data-oa="suspend">이용 중지</button>`)).join('')}</tbody></table></div>
    </section>

    ${stopped.length ? `<section class="h-sec"><div class="h-box-head"><h3>중지·거절 ${stopped.length}</h3></div>
      <div class="card"><table class="tbl"><tbody>${stopped.map((m) => row(m, `<button class="btn small" data-oa="approve">다시 승인</button>`)).join('')}</tbody></table></div></section>` : ''}`;

  main.querySelector('#copyInv').onclick = async () => {
    try { await navigator.clipboard.writeText(invite); toast('안내 문구를 복사했습니다. 카톡 등에 붙여넣으세요.'); }
    catch { modal('직원 가입 안내 문구', `<textarea rows="8" style="width:100%">${esc(invite)}</textarea>`, async () => {}, '닫기'); }
  };
  main.querySelectorAll('[data-oa]').forEach((b) => b.onclick = async () => {
    const action = b.dataset.oa, id = b.closest('tr').dataset.m;
    if (action !== 'approve' && !confirm(action === 'reject' ? '이 가입 신청을 거절할까요?' : '이 직원의 이용을 중지할까요?')) return;
    b.disabled = true;
    const { error: e } = await sb.rpc('owner_manage', { target: id, action });
    if (e) { b.disabled = false; return fail(e); }
    toast(action === 'approve' ? '승인했습니다.' : '처리했습니다.'); render();
  });
}

// =====================================================================
//  대리점 개설 신청 (신규 대리점) / 개설 신청 검토·코드 발급 (본사)
// =====================================================================
const OB_STEPS = [['draft', '서류 작성'], ['submitted', '제출·본사 검토'], ['approved', '검토 완료'], ['issued', '코드 발급']];
const OB_LABEL = { draft: '작성 중', submitted: '검토 대기', revise: '보완 요청', approved: '검토 완료', issued: '코드 발급' };
const obStepIdx = (s) => ({ draft: 0, revise: 0, submitted: 1, approved: 2, issued: 3 }[s] ?? 0);
const MAIL_TO = cfg.MAIL_TO || '(04513) 서울특별시 중구 세종대로 39, 대한상공회의소 7층 한국정보통신㈜ 채널영업2팀';
// 신규 대리점 개설 서류는 가입 때 적은 KICC 영업담당자 앞으로 (없으면 기본 받는 곳)
const MAIL_BASE = cfg.MAIL_BASE || '(04513) 서울특별시 중구 세종대로 39, 대한상공회의소 7층 한국정보통신㈜';
let obRep = '';
const obMailTo = () => (obRep ? `${MAIL_BASE} ${obRep} 앞` : MAIL_TO);

// ---------- 기본 정보(개설 신청서) 입력 항목: 원본 신청서 순서 그대로 ----------
const OB_INFO = [
  { t: '1. 사업자 정보', f: [
    { k: 'corp_type', l: '사업자 구분', type: 'radio', opt: ['개인', '법인'], req: 1 },
    { k: 'own', l: '사무실', type: 'radio', opt: ['자가', '임차'], req: 1 },
    { k: 'agency', l: '상호(법인명)', req: 1 }, { k: 'bizno', l: '사업자등록번호', req: 1, ph: '000-00-00000' },
    { k: 'rep', l: '대표자', req: 1 }, { k: 'open_date', l: '개업연월일', ph: '예) 2020-03-01' },
    { k: 'addr', l: '사업장 주소', req: 1, wide: 1 }, { k: 'zip', l: '우편번호' }, { k: 'emp_cnt', l: '종업원 수(명)' },
    { k: 'tel', l: '대표번호', req: 1 }, { k: 'mobile', l: '휴대폰' }, { k: 'fax', l: 'FAX' }, { k: 'email', l: '이메일', req: 1 },
    { k: 'homepage', l: '홈페이지' }, { k: 'biz_type', l: '업태', req: 1 }, { k: 'biz_item', l: '종목', req: 1 }] },
  { t: '2. 영업 현황', hint: '취급 중인 솔루션과 VAN 실적을 적어 주세요. 없는 칸은 비워 두세요.', f: [
    { k: 'org_sales', l: '영업 인원(명)' }, { k: 'org_support', l: '지원 인원(명)' }, { k: 'org_dev', l: '개발 인원(명)' }, { k: 'org_ext', l: '외부영업(명)' }],
    rows: { k: 'sols', n: 5, l: '취급 솔루션', cols: [['cat', '구분 (포스·키오스크 등)'], ['name', '솔루션명'], ['mer', '주요 가맹점 · 규모']] },
    rows2: [{ k: 'vans', n: 3, l: '보유 실적 (VAN사별)', cols: [['name', 'VAN 사명'], ['cnt', '실적 건수(건)'], ['amt', '실적 금액(백만원)']] },
            { k: 'plans', n: 3, l: 'KICC 실적 계획', yearLabel: 1, cols: [['cnt', '실적 건수(건)'], ['amt', '실적 금액(백만원)']] }] },
  { t: '3. 사업 계획', f: [{ k: 'plan_text', l: '참여 동기, 영업 전략, 목표 가맹점 등', type: 'textarea', wide: 1 }] },
  { t: '4. 대표자 정보 (실제 대표자 기준)', f: [
    { k: 'cv_name', l: '성명' }, { k: 'cv_birth', l: '생년월일', type: 'date' }, { k: 'cv_addr', l: '주소', wide: 1 }],
    rows: { k: 'careers', n: 5, l: '주요 경력 (VAN 경력 위주, 없으면 현재 사업)', cols: [['ym', '기간 (예: 2019.03~2022.02)'], ['t', '경력 사항'], ['n', '비고']] } },
  { t: '5. 담보 제공 계획', f: [
    { k: 'col_type', l: '담보 종류', type: 'radio', opt: ['보증보험', '기타', '미정'] }, { k: 'col_note', l: '기타일 때 내용' },
    { k: 'col_amt', l: '담보 금액' }, { k: 'col_date', l: '설정 예정일', type: 'date' }] },
  { t: '보안서약서 대상 직원', hint: 'VAN 업무를 하는 직원 이름만 적어 주세요. 대표자를 포함해 1인 1부씩 개인 보안서약서가 출력됩니다. (신청서에는 들어가지 않습니다)', f: [],
    rows: { k: 'emps', n: 10, l: '직원 이름', cols: [['name', '이름']] } },
  { t: '연대보증인 (법인만)', hint: '법인 대리점만 대표자가 연대보증인이 됩니다. 대리점 계약서와 연대보증승락서에 들어갑니다. 개인사업자는 작성하지 않습니다.', guar: 1, f: [
    { k: 'g_name', l: '이름', req: 1, corp: 1 }, { k: 'g_birth', l: '생년월일', type: 'date', req: 1, corp: 1 }, { k: 'g_addr', l: '주소', req: 1, wide: 1, corp: 1 }] },
  { t: '거래대금 입금계좌·거래 담당자', f: [
    { k: 'bank', l: '은행명', req: 1 }, { k: 'branch', l: '지점명' }, { k: 'holder', l: '예금주', req: 1 }, { k: 'account', l: '계좌번호', req: 1 },
    { k: 'mgr_dept', l: '담당 부서' }, { k: 'mgr_name', l: '담당자' }, { k: 'mgr_tel', l: '담당자 전화' },
    { k: 'use_seal', l: '법인인감 외 사용인감을 따로 씁니다 (사용인감계 추가, 법인만)', type: 'check', wide: 1, corp: 1 }] },
  { t: '서류 작성일', hint: '비워 두면 날짜 칸이 빈칸으로 출력되어 날인할 때 손으로 적을 수 있습니다.', f: [{ k: 'doc_date', l: '신청서·계약서·서약서 작성일', type: 'date' }] },
];
const OB_REQ_F = OB_INFO.flatMap((s) => s.f.filter((f) => f.req));
const reqKeys = (d) => OB_REQ_F.filter((f) => !f.corp || d.corp_type === '법인').map((f) => f.k);

// 고지사항 7문항 (여신전문금융업법 제16조의3 제2항) — 별지 제3호 서식 2026.12.1. 개정본
const OB_NOTICE = [
  '피한정후견인 또는 피성년후견인',
  '파산선고를 받고 복권되지 아니한 자',
  '여신전문금융업법에 따라 벌금 이상의 실형을 선고받고 그 집행이 끝나거나(집행이 끝난 것으로 보는 경우를 포함한다) 집행이 면제된 날부터 2년이 지나지 아니한 자',
  '여신전문금융업법에 따라 가맹점모집인의 등록이 취소(제1호 또는 제2호에 해당하여 등록이 취소된 경우는 제외한다)된 후 2년이 지나지 아니한 자',
  '영업에 관하여 성년자와 같은 능력을 가지지 아니한 미성년자로서 그 법정대리인이 제1호부터 제4호까지의 어느 하나에 해당하는 자',
  '법인 또는 법인이 아닌 사단이나 재단으로서 그 임원이나 관리인 가운데 제1호부터 제4호까지의 어느 하나에 해당하는 자가 있는 자',
  '관할 세무서장에게 사업자등록을 아니한 자',
];

// 원본 우편 발송 목록 (기본 정보에 따라 자동 구성). s: 민감 서류 → 포털에 올리지 않음
function mailItems(d = {}) {
  const corp = d.corp_type === '법인';
  const staff = staffList(d).length || 1;
  const L = [
    ['g', '작성·날인 서류 (파트너센터에서 출력)'],
    ['apply', '대리점 개설 신청서', 1, '내용 확인 후 날인'],
    ['c_main', '대리점 계약서', corp ? 3 : 2, corp ? '계인·간인·직인, 연대보증인(대표자) 날인 / 본사 날인 후 대리점·연대보증인용 반송' : '계인·간인·직인 / 본사 날인 후 대리점용 반송'],
    ['c_fee', '가맹점관리수수료 및 DDC 지급수수료 관련 특약서', 2, '계인·간인·직인'],
    ['c_lease', '신용카드조회기 임대차 계약서', 2, '계인·간인·직인'],
    ['c_ddc', 'DDC 매출전표 투입업무 특약서', 2, '계인·간인·직인'],
    ['f_bank', '거래처 등록 및 거래대금 입금계좌(인감) 신고서', 1, '인감 날인, 통장 인감과 동일'],
    ['f_sec', '보안서약서 (대리점용)', 1, '대표자 날인'],
    ['f_secp', '보안서약서 (개인용)', staff, '대표자 포함 VAN 업무 임직원 각자 서명'],
    ...(corp ? [['f_guar', '연대보증승락서', 1, '연대보증인(대표자) 날인']] : []),
    ...(corp && d.use_seal ? [['f_seal', '사용인감계', 1, '사용인감 날인']] : []),
    ['notice', '가맹점모집인 등록신청인 고지사항', 1, '자필로 체크 후 서명·날인'],
    ['g', '발급·사본 서류'],
    ['biz_reg', '사업자등록증 사본', 2, ''],
    ['bankbook', '결제구좌 통장 사본', 1, ''],
    ...(d.own === '임차' ? [['lease', '사무실 임대차계약서 사본', 1, '']] : []),
    ['g', '개인정보 포함 서류 (우편으로만 제출)'],
    ['rep_reg', '대표자 주민등록표(등본)', 1, '', 1],
    ['rep_id', '대표자 신분증 사본', 1, '', 1],
    ['rep_seal', '대표자 인감증명서', 2, '', 1],
    ...(corp ? [['g_reg', '연대보증인(대표자) 주민등록등본', 1, '', 1], ['g_seal', '연대보증인(대표자) 인감증명서', 1, '', 1],
      ['g_tax', '연대보증인(대표자) 재산세 과세 증명서', 1, '', 1]] : []),
    ...(corp ? [['corp_seal', '법인 인감증명서', 3, '', 1], ['corp_reg', '법인 등기사항전부증명서', 1, '', 1], ['corp_aoi', '법인 정관 사본', 1, '', 1]] : []),
  ];
  return L.map(([k, t, n, note, s]) => (k === 'g' ? { group: t } : { k, t, n, note, s: !!s }));
}

async function loadOnboard(appId) {
  const [t, d, f] = await Promise.all([
    sb.from('onboard_doc_types').select('*').eq('active', true).order('sort'),
    sb.from('onboard_docs').select('*').eq('app_id', appId),
    sb.from('onboard_files').select('*').eq('app_id', appId).order('id'),
  ]);
  for (const r of [t, d, f]) if (r.error) throw r.error;
  return { types: t.data, docs: d.data, files: f.data };
}
const noticeYes = (n) => OB_NOTICE.map((_, i) => n?.[`q${i + 1}`] === '예');
// 서류별 완료 여부
function docState(type, docs, files, info = {}) {
  const doc = docs.find((x) => x.doc_key === type.key);
  const fl = files.filter((x) => x.doc_key === type.key);
  const d = doc?.data || {};
  let done, required = type.required;
  if (type.key === 'apply') done = reqKeys(d).every((k) => String(d[k] ?? '').trim());
  else if (type.key === 'notice') done = OB_NOTICE.every((_, i) => d[`q${i + 1}`]);
  else if (type.key === 'mail') done = !!d.sent;
  else if (type.kind === 'form') done = !!doc;
  else done = fl.length > 0;
  if (type.key === 'lease') required = info.own === '임차';
  const hq = doc?.status === 'ok' ? 'ok' : doc?.status === 'revise' ? 'revise' : null;
  return { doc, files: fl, done, hq, required };
}
function stepper(status) {
  const idx = obStepIdx(status);
  return `<ol class="ob-steps">${OB_STEPS.map(([k, l], i) => `<li class="${i < idx ? 'done' : i === idx ? 'cur' : ''}"><span>${i < idx ? '✓' : i + 1}</span>${l}${i === 0 && status === 'revise' ? ' <b class="ob-rev">보완</b>' : ''}</li>`).join('')}</ol>`;
}
function docChip(st2, editable) {
  if (st2.hq === 'ok') return '<span class="ob-chip ok">확인 완료</span>';
  if (st2.hq === 'revise') return '<span class="ob-chip rev">보완 필요</span>';
  return st2.done ? '<span class="ob-chip done">준비 완료</span>' : `<span class="ob-chip">${editable ? '미완료' : '미제출'}</span>`;
}

// ---------- 서류 PDF 자동 작성 (원본 양식 PDF 위에 값을 채움) ----------
let pdfLibs = null;
async function pdfKit() {
  if (!pdfLibs) {
    const [pl, fk, pf, df, font] = await Promise.all([import('./vendor/pdf-lib.js'), import('./vendor/fontkit.js'),
      import('./pdffill.js?v=a744490'), import('./docfill.js?v=a744490'), fetch('fonts/kr.ttf').then((r) => r.arrayBuffer())]);
    pdfLibs = { lib: { PDFDocument: pl.PDFDocument, rgb: pl.rgb, fontkit: fk.default }, ...pf, docData: df.docData, font };
  }
  return pdfLibs;
}
const tplCache = {};
async function tplFile(name, type) {
  if (!tplCache[name]) {
    const { data, error } = await sb.storage.from(BUCKET).download(`templates/${name}`);
    if (error) throw new Error('양식 파일을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    tplCache[name] = type === 'json' ? JSON.parse(await data.text()) : await data.arrayBuffer();
  }
  return tplCache[name];
}
function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}
// which: apply(개설 신청서) | forms(계약서·신고서·서약서) | all(전체 + 고지사항 원본)
async function buildPdfBytes(which, info, app) {
  const K = await pdfKit();
  const sub = app.submitted_at ? new Date(app.submitted_at) : null;
  const data = K.docData(info, { appNo: app.id, recvDate: sub ? `${sub.getFullYear()}. ${sub.getMonth() + 1}. ${sub.getDate()}.` : undefined });
  const build = async (n, opt = {}) => K.buildPdf(K.lib, await tplFile(`${n}.pdf`), await tplFile(`${n}.json`, 'json'), K.font, data, '', opt);
  if (which === 'apply') return build('apply');
  if (which === 'forms') return build('forms', { bundle: true });
  if (which.startsWith('doc:')) {        // 서류 하나만 다시 받기 (부수 반영)
    const k = which.slice(4);
    if (k === 'apply_1') return build('apply');
    if (k === 'notice') return tplFile('notice.pdf');
    return build('forms', { bundle: true, only: [k] });
  }
  const out = await K.lib.PDFDocument.create();
  for (const src of [await build('apply'), await build('forms', { bundle: true }), await tplFile('notice.pdf')]) {
    const d = await K.lib.PDFDocument.load(src);
    (await out.copyPages(d, d.getPageIndices())).forEach((p) => out.addPage(p));
  }
  out.setTitle(`개설 서류 일체_${info.agency || ''}`);
  return out.save();
}
async function makePdf(which, info, app) {
  const nm = (info.agency || '대리점').replace(/[\\/:*?"<>|]/g, '');
  const bytes = await buildPdfBytes(which, info, app);
  const one = which.startsWith('doc:') ? sealSteps(info).find((x) => x.k === which.slice(4)) : null;
  const title = which === 'all' ? `개설 서류 인쇄용_${nm} (1부·단면 인쇄).pdf`
    : one ? `${one.t} ${one.n}부_${nm}.pdf` : `${which === 'apply' ? '대리점 개설 신청서' : '계약서·신고서·서약서 인쇄용'}_${nm}.pdf`;
  saveBlob(new Blob([bytes], { type: 'application/pdf' }), title);
}

// ---------- 날인 가이드 (PDF 내려받기 전) ----------
function sealSteps(info) {
  const corp = info.corp_type === '법인';
  const seal = corp ? '법인인감' : '대표자 인감';
  const staff = staffList(info);
  const L = [
    { k: 'apply_1', t: '대리점 개설 신청서', n: 1, s: [`2쪽 하단 <b>신청인 대표자 (인)</b>에 ${seal}`] },
    { k: 'c_main', t: '대리점 계약서', n: corp ? 3 : 2, s: [`첫 장 <b>계인</b>(${corp ? '3부' : '2부'}를 옆으로 맞대어 경계에 반씩)`, '모든 쪽 경계에 <b>간인</b>(앞 장을 접어 접힌 선에 반씩)', `마지막 쪽 <b>"대리점" 대표자 (인)</b>에 ${seal}`, ...(corp ? ['3부는 <b>본사·대리점·연대보증인 보관용</b>입니다. 3부 모두 날인'] : []),
      ...(corp ? ['같은 쪽 <b>"연대보증인" 이름 (인)</b>에 대표자 <b>개인 인감</b>'] : [])] },
    { k: 'c_fee', t: '가맹점관리수수료 및 DDC 지급수수료 관련 특약서', n: 2, s: ['첫 장 <b>계인</b>', '모든 쪽 사이 <b>간인</b>', `마지막 쪽 <b>"대리점" 대표자 (인)</b>에 ${seal}`] },
    { k: 'c_ddc', t: 'DDC 매출전표 투입업무 특약서', n: 2, s: ['첫 장 <b>계인</b>', '모든 쪽 사이 <b>간인</b>', `마지막 쪽 <b>"대리점" 대표자 (인)</b>에 ${seal}`] },
    { k: 'c_lease', t: '신용카드조회기 임대차 계약서', n: 2, s: ['첫 장 <b>계인</b>', '모든 쪽 사이 <b>간인</b>', `마지막 쪽 <b>"대리점" 대표자 (인)</b>에 ${seal}`] },
    { k: 'f_bank', t: '거래처 등록 및 입금계좌(인감) 신고서', n: 1, s: ['<b>&lt;신고인&gt;</b> 칸에 주소·상호·대표자를 <b>자필</b>로 기재',
      `<b>${corp ? '법인인감' : '대표자 인감'}</b> 칸에 ${seal}`, '<b>통장인감</b> 칸에 통장에 등록된 도장', ...(!corp ? [] : info.use_seal ? ['<b>사용인감</b> 칸에 사용인감'] : ['<b>사용인감</b> 칸: 사용인감이 <b>있으면</b> 사용인감도 날인 (없으면 비워 둠)'])] },
    { k: 'f_sec', t: '보안 서약서 (대리점용)', n: 1, s: [`마지막 쪽 <b>대표자 (인)</b>에 ${seal}`] },
    { k: 'f_secp', t: '개인정보보호(보안) 서약서 (개인용)', n: staff.length || 1, s: ['각 장 하단 <b>서약인 (인)</b>에 본인이 서명 또는 날인'] },
    ...(corp && info.use_seal ? [{ k: 'f_seal', t: '사용인감계', n: 1, s: ['<b>사용인감</b> 네모 칸에 앞으로 쓸 도장', '하단 <b>대표이사 (인)</b>에 법인인감'] }] : []),
    ...(corp ? [{ k: 'f_guar', t: '연대보증승락서', n: 1, s: ['하단 <b>연대보증인 이름 (인)</b>에 대표자 <b>개인 인감</b> (인감증명서와 같은 도장)'] }] : []),
    { k: 'notice', t: '가맹점모집인 등록신청인 고지사항', n: 1, s: ['7개 문항을 <b>자필</b>로 예/아니오에 ', '하단 <b>신청인 서명 및 날인</b>'] },
  ];
  return L;
}
async function sealGuide(info, app, which = 'all') {
  let pages = {};
  try {
    const K = await pdfKit();
    const data = K.docData(info, { appNo: app.id });
    const fl = await tplFile('forms.json', 'json');
    const off = which === 'all' ? 2 : 0;
    const r = K.docPages(fl, data, off, { bundle: true });
    pages = { ...r.pages, apply_1: { from: 1, to: 2 }, notice: { from: off + r.count + 1, to: off + r.count + 1 } };
  } catch (e) { /* 쪽 번호 없이 안내 */ }
  const corp = info.corp_type === '법인';
  const rows = sealSteps(info).filter((x) => which === 'all' || (which === 'apply' ? x.k === 'apply_1' : !['apply_1', 'notice'].includes(x.k)));
  const rg = (a) => (a.from === a.to ? `${a.from}쪽` : `${a.from}~${a.to}쪽`);
  const pg = (k) => { const p = pages[k]; if (!p || (which === 'apply' && k !== 'apply_1')) return ''; return p.copies && p.copies.length > 1 ? p.copies.map((c) => `${rg(c)}<br><small>${c.label}</small>`).join('<br>') : rg(p); };
  return `<div class="sg">
    <div class="sg-key"><div><b>${corp ? '법인인감' : '대표자 인감'}</b> 인감증명서와 같은 도장</div><div><b>간인</b> 겹친 두 쪽에 걸쳐 찍기</div><div><b>2부</b> 계약서는 2부 모두 각각 날인</div></div>
    <table class="tbl sg-tbl"><tr><th>서류</th><th>부수</th><th>쪽</th><th>날인·기재 방법</th></tr>
    ${rows.map((x) => `<tr><td><b>${esc(x.t)}</b></td><td class="c">${x.n}부</td><td class="c">${pg(x.k)}</td><td><ul>${x.s.map((t) => `<li>${t}</li>`).join('')}</ul></td></tr>`).join('')}</table>
    <p class="hint">${which === 'all' ? '쪽 번호는 [전체 서류 한 번에] PDF 기준입니다. 부수가 이미 들어 있으니 <b>1부·단면</b>으로 인쇄하세요.' : which === 'forms' ? '쪽 번호는 [계약서·신고서·서약서] PDF 기준입니다. <b>1부·단면</b>으로 인쇄하세요.' : ''}
      ${info.doc_date ? '' : ' 작성일을 비워 두어 날짜 칸이 빈칸입니다. 날인하는 날짜를 손으로 적어 주세요.'}
      ${info.use_seal && corp ? '' : ''} 날인한 원본은 [원본 서류 우편 발송] 목록과 함께 보내 주세요.</p></div>`;
}
function printGuide(html, info) {
  const w = window.open('', '_blank'); if (!w) return toast('팝업이 차단됐습니다. 브라우저에서 팝업을 허용해 주세요.', true);
  w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>날인 가이드_${esc(info.agency || '')}</title><style>
    @page{size:A4;margin:14mm}body{font-family:'Malgun Gothic',sans-serif;font-size:11.5px;color:#000}h1{font-size:18px;text-align:center;margin:0 0 10px}
    table{width:100%;border-collapse:collapse}th,td{border:1px solid #000;padding:5px 7px;vertical-align:top}th{background:#eee}td.c{text-align:center;white-space:nowrap}
    ul{margin:0;padding-left:16px}.sg-key{display:flex;gap:14px;margin-bottom:8px;font-size:11px}.hint{font-size:11px;margin-top:8px}.tool{text-align:center;margin:8px}@media print{.tool{display:none}}</style></head>
    <body><div class="tool"><button type="button" class="pr-btn">인쇄</button></div><h1>날인 가이드 — ${esc(info.agency || '')}</h1>${html}</body></html>`);
  w.document.close();
  w.document.querySelector('.pr-btn')?.addEventListener('click', () => w.print());   // 인라인 onclick 대신 (보안 정책 CSP)
}
// 애니메이션 날인 가이드: 실제로 만들어질 PDF 쪽 위에 도장이 찍히는 모습을 단계별로 보여준다
async function guideSlides(info, app) {
  const K = await pdfKit();
  const data = K.docData(info, { appNo: app.id });
  const fl = await tplFile('forms.json', 'json'), al = await tplFile('apply.json', 'json');
  const plan = K.pagePlan(fl, data, { bundle: true });
  const nApply = al.pages.length, nForms = plan.length, notice = nApply + nForms + 1;
  const { pages } = K.docPages(fl, data, nApply, { bundle: true });
  pages.apply_1 = { from: 1, to: nApply };
  pages.notice = { from: notice, to: notice };
  const corp = info.corp_type === '법인';
  const keep = (st) => !(st.k === 'g_name' && !corp) && !(st.k === 'box_사용인감' && !corp);   // 개인사업자는 사용인감 없음
  const optSeal = (st) => (st.k === 'box_사용인감' && !(corp && info.use_seal) ? { ...st, opt: true } : st);
  const stampsOf = (n) => {
    if (n <= nApply) return (al.stamps || []).filter((st) => st.p === n - 1 && keep(st)).map(optSeal);
    if (n === notice) return [{ x: 508, y: 156, k: 'notice' }];
    const src = plan[n - nApply - 1]?.src;
    return (fl.stamps || []).filter((st) => st.p === src && keep(st)).map(optSeal);
  };
  const S = [];
  const cm = pages.c_main;
  if (cm) {
    S.push({ kind: 'gyein', how: true, t: '계인 찍는 방법', p: cm.copies[0].from, p2: (cm.copies[1] || cm.copies[0]).from, sub: `양사 계약서 4종 공통 · 보관용 ${corp ? '3부(대리점 계약서)' : '2부'}의 첫 장 경계에 반씩`,
      s: ['보관용 계약서 첫 장을 <b>옆으로 나란히 맞대어</b> 놓고, <b>두 부의 경계에 도장이 반씩 걸치도록</b> 찍습니다.',
        '위쪽은 본사 자리, <b>아래쪽이 대리점 자리</b>입니다.' + (corp ? ' 3부면 1·2부 경계, 2·3부 경계에 각각 찍습니다.' : ''),
        '대리점 계약서 · 특약서 2종 · 임대차 계약서 <b>4종 모두</b> 각각 합니다.'] });
    S.push({ kind: 'ganin', how: true, t: '간인 찍는 방법', p: cm.from + 1, sub: '각 계약서의 모든 쪽 사이',
      s: ['앞 장(예: 2쪽)의 <b>아래쪽을 위로 접어</b> 다음 장(3쪽)이 드러나게 하고, <b>접힌 선에 도장이 반씩 걸치도록</b> 찍습니다.',
        '왼쪽은 본사 자리, <b>오른쪽이 대리점 자리</b>입니다.', '첫 장을 뺀 <b>모든 장</b>(1-2쪽, 2-3쪽 … 마지막 쪽까지)에, 계약서 4종 · 2부 모두 합니다.'] });
  }
  for (const x of sealSteps(info)) {
    const pg = pages[x.k]; if (!pg) continue;
    const c0 = pg.copies?.[0];
    const p = x.k === 'f_secp' ? pg.from : (c0 ? c0.to : pg.to);
    const rg = (a) => (a.from === a.to ? `${a.from}` : `${a.from}~${a.to}`);
    const sub = pg.copies && pg.copies.length > 1 ? `${x.n}부 · ${pg.copies.map((c) => `${rg(c)}쪽(${c.label.replace(' 보관용', '')})`).join(', ')}` : `${x.n}부 · ${rg(pg)}쪽`;
    if (x.k.startsWith('c_') && c0) S.push({ kind: 'contract', t: x.t, p, from: c0.from, to: c0.to, sub, s: x.s, stamps: stampsOf(c0.to) });
    else S.push({ kind: 'page', t: x.t, p, sub, s: x.s, stamps: stampsOf(p) });
  }
  return S;
}
function guideThenDownload(info, app, which) {
  modal('출력 전 날인 가이드', `<div class="ag" id="ag"><div class="ag-load">서류 미리보기를 준비하고 있습니다…</div></div>`, async () => {
    await makePdf(which, info, app); toast('PDF를 내려받았습니다.');
  }, '확인했어요 · PDF 내려받기', true);
  const root = document.querySelector('#ag');
  (async () => {
    try {
      const [S, bytes, V] = await Promise.all([guideSlides(info, app), buildPdfBytes('all', info, app), import('./viewer.js?v=a744490')]);
      const doc = await V.loadPdfBytes(bytes);
      const seal = info.corp_type === '법인' ? '법인인감' : '대표자 인감';
      root.innerHTML = `<div class="ag-key"><span><b>${seal}</b> 인감증명서와 같은 도장</span><span><b>계인</b> 2부 첫 장을 맞댄 경계에 반씩</span><span><b>간인</b> 쪽과 쪽 경계에 반씩</span></div>
        <div class="ag-body"><ol class="ag-list">${(() => { let d = 0, out = '', g = null;
          S.forEach((x, i) => {
            const grp = x.how ? 'how' : 'doc';
            if (grp !== g) { g = grp; out += `<li class="ag-grp">${grp === 'how' ? '먼저 보세요 · 날인 방법' : '서류별 날인 · 순서대로'}</li>`; }
            out += `<li data-i="${i}" class="${x.how ? 'how' : 'doc'}">${x.how ? '<em class="ag-tag">방법</em>' : `<em class="ag-no">${++d}</em>`}<b>${esc(x.t)}</b><small>${esc(x.sub)}</small></li>`;
          }); return out; })()}</ol>
        <div class="ag-main"><div class="ag-stage" id="agStage"></div><div class="ag-cap" id="agCap"></div>
        <div class="ag-nav"><button type="button" class="btn small" id="agPrev">← 이전</button><span id="agPos"></span><button type="button" class="btn small" id="agNext">다음 →</button></div>
        <div class="ag-nav2"><button type="button" class="btn small" id="agPrint">글로 된 가이드 인쇄</button></div></div></div>`;
      const W = Math.max(220, Math.min(330, (root.querySelector('.ag-main').clientWidth || 330) - 10));
      const pageCanvas = async (n, w) => { const c = document.createElement('canvas'); const sz = await V.renderPdfPage(doc, n, c, w); return { c, sz }; };
      let cur = 0, token = 0;
      const show = async (i) => {
        cur = (i + S.length) % S.length; const my = ++token;
        const x = S[cur], st = root.querySelector('#agStage');
        root.querySelectorAll('.ag-list li[data-i]').forEach((li) => li.classList.toggle('on', Number(li.dataset.i) === cur));
        root.querySelector('.ag-list li.on')?.scrollIntoView({ block: 'nearest' });
        root.querySelector('#agCap').innerHTML = `${x.how ? '<em class="ag-tag">방법</em> ' : ''}<b>${esc(x.t)}</b> <span class="muted">${esc(x.sub)}</span><ul>${x.s.map((t) => `<li>${t}</li>`).join('')}</ul>`;
        root.querySelector('#agPos').textContent = `${cur + 1} / ${S.length}`;
        const box = document.createElement('div'); box.className = 'ag-scene ag-' + x.kind;
        const mk = (cls, left, top) => { const s = document.createElement('div'); s.className = 'ag-stamp ' + cls; s.textContent = cls.includes('ghost') ? '본사' : '인'; s.style.left = left + 'px'; s.style.top = top + 'px'; return s; };
        if (x.kind === 'gyein') {
          // 2부의 첫 장을 옆으로 맞대고 → 경계선에 본사(위)·대리점(아래) 도장이 반씩 걸침
          const w = Math.round(Math.min(W * 0.62, 210)), h = Math.round(w * 1.414);
          for (const k of [0, 1]) {
            const { c } = await pageCanvas(k ? x.p2 : x.p, w); const pw = document.createElement('div'); pw.className = 'ag-page ag-side ag-side' + k;
            pw.style.left = (k * w) + 'px'; pw.append(c);
            const tag = document.createElement('div'); tag.className = 'ag-pgno'; tag.textContent = k ? '2부' : '1부'; pw.append(tag); box.append(pw);
          }
          box.style.width = (w * 2) + 'px'; box.style.height = h + 'px';
          const seam = document.createElement('div'); seam.className = 'ag-seam'; seam.style.left = w + 'px'; box.append(seam);
          box.append(mk('ghost', w, h * 0.43), mk('big', w, h * 0.58));
        } else if (x.kind === 'ganin') {
          // 3쪽 위에 2쪽을 겹쳐 두고 → 2쪽 오른쪽 절반을 앞으로 접어 → 접힌 가장자리와 3쪽에 걸쳐 도장
          const w = Math.round(W * 0.82), h = Math.round(w * 1.414);
          const p3 = await pageCanvas(x.p + 1, w), p2 = await pageCanvas(x.p, w);
          const img2 = p2.c.toDataURL('image/png');
          box.style.width = (w + 10) + 'px'; box.style.height = (h + 10) + 'px';
          const under = document.createElement('div'); under.className = 'ag-page ag-under'; under.style.left = '10px'; under.style.top = '10px'; under.append(p3.c);
          const lab3 = document.createElement('div'); lab3.className = 'ag-pgno'; lab3.textContent = `${x.p + 1}쪽`; under.append(lab3);
          const top = document.createElement('div'); top.className = 'ag-top'; top.style.width = w + 'px'; top.style.height = h + 'px';
          // 2쪽 아래쪽 절반을 위로 접어 올림 → 접힌 선(가운데)과 3쪽에 걸쳐 도장
          const half = (cls, pos) => { const d = document.createElement('div'); d.className = cls; d.style.width = w + 'px'; d.style.height = (h / 2) + 'px';
            d.style.backgroundImage = `url(${img2})`; d.style.backgroundSize = `${w}px ${h}px`; d.style.backgroundPosition = pos; return d; };
          const upper = half('ag-half ag-upper', '0 0');
          const flap = document.createElement('div'); flap.className = 'ag-flap'; flap.style.width = w + 'px'; flap.style.height = (h / 2) + 'px'; flap.style.top = (h / 2) + 'px';
          const front = half('ag-face ag-front', `0 -${h / 2}px`); const back = document.createElement('div'); back.className = 'ag-face ag-back';
          flap.append(front, back);
          const lab2 = document.createElement('div'); lab2.className = 'ag-pgno ag-pgno-l'; lab2.textContent = `${x.p}쪽`; upper.append(lab2);
          top.append(upper, flap); box.append(under, top);
          box.append(mk('ghost ag-ghost-ganin', w * 0.4, h / 2), mk('big ag-stamp-ganin', w * 0.62, h / 2));
        } else if (x.kind === 'contract') {
          // 한 화면에: [2부 첫 장 | 1부 첫 장] 계인 → 쪽 경계 간인 → 마지막 쪽 서명란 인감
          const n = x.to - x.from + 1;
          const stageW = Math.max(300, (st.clientWidth || 480) - 36);
          const show3 = [x.from, ...(n >= 3 ? [x.from + 1] : []), ...(n >= 2 ? [x.to] : [])];
          const gap = 22, tw = Math.round(Math.min(150, (stageW - gap * (show3.length + 0.6)) / (show3.length + 0.35)));
          const th = Math.round(tw * 1.414);
          box.classList.add('ag-row'); box.style.height = (th + 34) + 'px';
          let left = Math.round(tw * 0.35), d = 0.3;
          const ghost = document.createElement('div'); ghost.className = 'ag-page ag-ghostcopy'; ghost.style.left = '0px'; ghost.style.width = Math.round(tw * 0.35) + 'px'; ghost.style.height = th + 'px';
          ghost.innerHTML = '<span>2부</span>'; box.append(ghost);
          const at = (cls, lx, ty, label) => { const s = mk('seq ' + cls, lx, ty); s.textContent = label; s.style.animationDelay = d + 's'; d += 0.55; box.append(s); return s; };
          const pos = [];
          for (const [j, pn] of show3.entries()) {
            const { c, sz } = await pageCanvas(pn, tw);
            const pw = document.createElement('div'); pw.className = 'ag-page ag-thumb'; pw.style.left = left + 'px'; pw.append(c);
            const tag = document.createElement('div'); tag.className = 'ag-pgno'; tag.textContent = `${pn}쪽`; pw.append(tag); box.append(pw);
            pos.push({ pn, left, sz });
            if (j < show3.length - 1) {
              const nx = show3[j + 1];
              if (nx !== pn + 1) { const dots = document.createElement('div'); dots.className = 'ag-dots'; dots.style.left = (left + tw) + 'px'; dots.style.width = gap + 'px'; dots.style.top = (th / 2 - 30) + 'px'; dots.textContent = '…'; box.append(dots); }
            }
            left += tw + gap;
          }
          box.style.width = (left - gap + 4) + 'px';
          at('mini gy', Math.round(tw * 0.35), th * 0.58, '계인');
          // 간인: [간인 찍는 방법]과 같은 모습 — 앞 장 아래쪽을 접어 올린 상태로, 접힌 선(쪽 가운데)에 걸쳐 오른쪽(대리점 자리)에 찍기
          const ganinOn = pos.length >= 3 ? [1] : pos.slice(1).map((_, j) => j + 1);
          for (const j of ganinOn) {
            const ov = document.createElement('div'); ov.className = 'ag-foldov'; ov.style.left = pos[j].left + 'px'; ov.style.width = tw + 'px'; ov.style.height = Math.round(th / 2) + 'px';
            ov.innerHTML = `<span>${pos[j].pn - 1}쪽 접어 올림</span>`; box.append(ov);
            at('mini gn', pos[j].left + tw * 0.62, th / 2, '간인');
          }
          const lp = pos[pos.length - 1];
          (x.stamps || []).forEach((p) => at(p.k.startsWith('box_') ? 'box' : '', lp.left + (p.x / lp.sz.w) * tw, (1 - p.y / lp.sz.h) * th, '인'));
          const cap = document.createElement('div'); cap.className = 'ag-rowcap';
          cap.innerHTML = `<span><i class="gy"></i>계인 · 첫 장(2부 맞댄 경계)</span><span><i class="gn"></i>간인 · 앞 장 접은 선, 모든 쪽 경계(${n - 1}곳)</span><span><i></i>인감 · 서명란</span>`;
          box.append(cap);
        } else {
          const { c, sz } = await pageCanvas(x.p, W);
          const pw = document.createElement('div'); pw.className = 'ag-page'; pw.append(c); box.append(pw);
          const H = W * sz.h / sz.w;
          (x.stamps || []).forEach((p, j) => { const s = mk((p.k.startsWith('box_') ? 'box' : '') + (p.opt ? ' opt' : ''), p.x / sz.w * W, (1 - p.y / sz.h) * H);
            if (p.opt) s.textContent = '있으면'; s.style.animationDelay = (0.4 + j * 0.6) + 's'; pw.append(s); });
          const tag = document.createElement('div'); tag.className = 'ag-pgno'; tag.textContent = `${x.p}쪽`; pw.append(tag);
        }
        if (my !== token) return;
        st.innerHTML = ''; st.append(box);
      };
      root.querySelector('#agPrev').onclick = () => show(cur - 1);
      root.querySelector('#agNext').onclick = () => show(cur + 1);
      root.querySelectorAll('.ag-list li[data-i]').forEach((li) => li.onclick = () => show(Number(li.dataset.i)));
      root.querySelector('#agPrint').onclick = async () => printGuide(await sealGuide(info, app, 'all'), info);
      show(0);
    } catch (e) {
      console.error(e);
      root.innerHTML = await sealGuide(info, app, which);   // 미리보기를 못 만들면 글로 된 가이드
    }
  })();
}

async function openNoticePdf() {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl('templates/notice.pdf', 600);
  if (error) return fail(error);
  window.open(data.signedUrl, '_blank');
}
function bindMakeDocs(root, info, app) {
  root.querySelectorAll('[data-guide]').forEach((b) => b.onclick = () => guideThenDownload(info, app, 'all'));
  root.querySelectorAll('[data-pdf]').forEach((b) => b.onclick = async () => {
    if (!isAdmin() && !b.dataset.pdf.startsWith('doc:')) return guideThenDownload(info, app, b.dataset.pdf);   // 대리점은 날인 가이드를 먼저 보여줌
    const t = b.innerHTML; b.disabled = true; b.textContent = 'PDF 만드는 중…';
    try { await makePdf(b.dataset.pdf, info, app); toast('PDF를 내려받았습니다.'); } catch (e) { fail(e); }
    b.disabled = false; b.innerHTML = t;
  });
  root.querySelectorAll('[data-npdf]').forEach((b) => b.onclick = openNoticePdf);
  root.querySelectorAll('[data-mlist]').forEach((b) => b.onclick = () => printMailList(info, app));
}
function staffList(d) {
  return [...new Set([String(d.rep || '').trim(), ...(d.emps || []).map((e) => String(e.name || '').trim())].filter(Boolean))];
}

// 원본 발송 목록 출력 (봉투에 동봉)
function printMailList(info, app, received = null) {
  const items = mailItems(info);
  const w = window.open('', '_blank');
  if (!w) return toast('팝업이 차단됐습니다. 브라우저에서 팝업을 허용해 주세요.', true);
  let n = 0;
  const rows = items.map((x) => x.group ? `<tr class="g"><td colspan="5">${esc(x.group)}</td></tr>`
    : `<tr><td class="c">${++n}</td><td>${esc(x.t)}${x.s ? ' <small>개인정보</small>' : ''}</td><td class="c">${x.n}</td><td>${esc(x.note)}</td><td class="c">${received ? (received[x.k] ? '✔' : '') : ''}</td></tr>`).join('');
  w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>원본 서류 발송 목록</title>
    <style>@page{size:A4;margin:15mm}body{font-family:'Malgun Gothic',sans-serif;color:#000;margin:0;font-size:12.5px}
    h1{text-align:center;font-size:21px;margin:4px 0 14px;letter-spacing:.1em}.info{width:100%;border-collapse:collapse;margin-bottom:10px}
    .info td,.info th{border:1px solid #000;padding:6px 8px}.info th{background:#eee;width:16%;text-align:left}
    table.l{width:100%;border-collapse:collapse}table.l th,table.l td{border:1px solid #000;padding:5px 7px}table.l th{background:#eee}
    .c{text-align:center;width:40px}tr.g td{background:#f4f4f4;font-weight:700}small{border:1px solid #c00;color:#c00;border-radius:3px;padding:0 3px;font-size:10px}
    .to{margin-top:14px;border:2px solid #000;padding:10px 12px;line-height:1.7}.tool{text-align:center;margin:10px}@media print{.tool{display:none}}</style></head><body>
    <div class="tool"><button type="button" class="pr-btn">인쇄</button></div>
    <h1>대리점 개설 원본 서류 발송 목록</h1>
    <table class="info"><tr><th>상호</th><td>${esc(info.agency || '')}</td><th>대표자</th><td>${esc(info.rep || '')}</td></tr>
      <tr><th>사업자번호</th><td>${esc(info.bizno || '')}</td><th>신청번호</th><td>${app.id} (${esc(info.corp_type || '')}사업자)</td></tr></table>
    <table class="l"><tr><th>No</th><th>서류</th><th>부수</th><th>비고</th><th>${received ? '수령' : '동봉'}</th></tr>${rows}</table>
    <div class="to"><b>보내실 곳</b><br>${esc(obMailTo())}<br>※ 개인정보가 포함된 서류(신분증·등본·인감증명서 등)는 파트너센터에 올리지 말고 이 목록과 함께 우편으로만 보내 주세요.<br>※ 계약서는 보관용 부수 모두 첫 장 계인, 쪽 사이 간인, 서명란 날인을 해 주세요. 본사 날인 후 대리점(·연대보증인) 보관용을 돌려드립니다.</div>
    </body></html>`);
  w.document.close();
  w.document.querySelector('.pr-btn')?.addEventListener('click', () => w.print());   // 인라인 onclick 대신 (보안 정책 CSP)
}

// ---------- 기본 정보 입력 화면 ----------
function infoField(f, d) {
  const v = d[f.k];
  const req = f.req ? ' <b class="req-mark">*</b>' : '';
  if (f.type === 'radio') return `<div class="field ${f.wide ? 'wide' : ''}"><span>${esc(f.l)}${req}</span><div class="ob-radios">${f.opt.map((o) =>
    `<label><input type="radio" name="${f.k}" value="${esc(o)}" ${v === o ? 'checked' : ''}> ${esc(o)}</label>`).join('')}</div></div>`;
  if (f.type === 'checks') return `<div class="field ${f.wide ? 'wide' : ''}"><span>${esc(f.l)}</span><div class="ob-radios">${f.opt.map((o) =>
    `<label><input type="checkbox" name="${f.k}" value="${esc(o)}" ${(v || []).includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('')}</div></div>`;
  if (f.type === 'check') return `<label class="field wide ob-check"><input type="checkbox" name="${f.k}" value="1" ${v ? 'checked' : ''}> ${esc(f.l)}</label>`;
  if (f.type === 'textarea') return `<label class="field wide"><span>${esc(f.l)}${req}</span><textarea name="${f.k}" rows="4">${esc(v || '')}</textarea></label>`;
  return `<label class="field ${f.wide ? 'wide' : ''}"><span>${esc(f.l)}${req}</span><input type="${f.type === 'date' ? 'date' : 'text'}" name="${f.k}" value="${esc(v || '')}" placeholder="${esc(f.ph || '')}"></label>`;
}
function infoRows(r, d) {
  const y = new Date().getFullYear();
  return `<div class="ob-rows"><div class="ob-rows-t">${esc(r.l)}</div><div class="tbl-wrap"><table class="tbl ob-rtbl"><tr><th>${r.yearLabel ? '연도' : 'No'}</th>${r.cols.map(([, l]) => `<th>${esc(l)}</th>`).join('')}</tr>
    ${Array.from({ length: r.n }, (_, i) => `<tr><td class="c">${r.yearLabel ? y + i : i + 1}</td>${r.cols.map(([k]) =>
      `<td><input type="text" name="${r.k}.${i}.${k}" value="${esc(d[r.k]?.[i]?.[k] || '')}"></td>`).join('')}</tr>`).join('')}</table></div></div>`;
}
function readInfo(f) {
  const fd = new FormData(f), d = {};
  for (const s of OB_INFO) {
    for (const x of s.f) d[x.k] = x.type === 'checks' ? fd.getAll(x.k) : x.type === 'check' ? !!fd.get(x.k) : String(fd.get(x.k) ?? '').trim();
    for (const r of [s.rows, ...(s.rows2 || [])].filter(Boolean)) {
      d[r.k] = Array.from({ length: r.n }, (_, i) => Object.fromEntries(r.cols.map(([k]) => [k, String(fd.get(`${r.k}.${i}.${k}`) ?? '').trim()])));
      while (d[r.k].length && Object.values(d[r.k].at(-1)).every((v) => !v) && !r.yearLabel) d[r.k].pop();
    }
  }
  return d;
}
function viewInfoEdit(main, app, doc) {
  const d = { ...(doc?.data || {}) };
  if (!doc) Object.assign(d, { agency: app.company_name || '', email: app.email || '', tel: app.phone || '' });
  main.innerHTML = `<div class="bar"><button class="btn" id="back">← 개설 신청</button><div class="grow"></div>${isAdmin() ? '<span class="muted small" style="margin-right:8px">본사에서 대신 수정 · 저장하면 확인 완료로 표시</span>' : ''}<button class="btn primary" id="saveTop">저장</button></div>
    <div class="ob-banner info"><b>대리점 개설 신청서</b>와 같은 순서입니다. <b class="req-mark">*</b> 표시만 채우면 제출할 수 있고, 나머지도 채울수록 신청서가 완성됩니다.
      입력한 내용은 계약서·신고서·서약서에도 자동으로 들어갑니다.</div>
    <form id="infoForm" class="ob-info">${OB_INFO.map((s) => `<section class="card ob-sec"><h3>${esc(s.t)}</h3>${s.hint ? `<p class="hint">${esc(s.hint)}</p>` : ''}
      ${s.guar ? '<div class="ob-guar"><button type="button" class="btn small" id="guarRep">대표자 정보로 채우기 (이력서의 생년월일·주소)</button> </div>' : ''}
      <div class="ob-form">${s.f.map((f) => infoField(f, d)).join('')}</div>
      ${[s.rows, ...(s.rows2 || [])].filter(Boolean).map((r) => infoRows(r, d)).join('')}</section>`).join('')}
      <div class="ob-submit"><div>저장 후 [개설 신청] 화면에서 서류를 PDF로 내려받을 수 있습니다.</div><button class="btn primary">저장</button></div></form>`;
  const f = main.querySelector('#infoForm');
  const back = () => { st.obEdit = null; render(); };
  main.querySelector('#back').onclick = () => { if (confirm('저장하지 않은 내용은 사라집니다. 나갈까요?')) back(); };
  main.querySelector('#saveTop').onclick = () => f.requestSubmit();
  const guarSec = main.querySelector('#guarRep')?.closest('section');
  const guarCheck = () => {   // 연대보증인 칸은 법인일 때만 보임
    const v = readInfo(f);
    if (guarSec) guarSec.hidden = v.corp_type !== '법인';
    const seal = f.querySelector('[name=use_seal]')?.closest('label');
    if (seal) seal.hidden = v.corp_type !== '법인';
  };
  f.addEventListener('change', guarCheck); guarCheck();
  main.querySelector('#guarRep').onclick = () => {
    f.g_name.value = f.cv_name.value || f.rep.value; f.g_birth.value = f.cv_birth.value; f.g_addr.value = f.cv_addr.value; guarCheck();
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const v = readInfo(f);
    if (v.corp_type !== '법인') Object.assign(v, { g_name: '', g_birth: '', g_addr: '', use_seal: false });
    const miss = OB_REQ_F.filter((x) => reqKeys(v).includes(x.k) && !String(v[x.k] ?? '').trim()).map((x) => x.l);
    try {
      const hqFix = isAdmin() ? { status: 'ok', revise_note: '' } : {};   // 본사가 직접 고치면 확인 완료로
      const r = doc ? await sb.from('onboard_docs').update({ data: v, ...hqFix }).eq('id', doc.id)
                    : await sb.from('onboard_docs').insert({ app_id: app.id, doc_key: 'apply', data: v, ...hqFix });
      if (r.error) throw r.error;
      await sb.from('onboard_apps').update({ company_name: v.agency, biz_no: v.bizno, ceo_name: v.rep, phone: v.tel || v.mobile, email: v.email, address: v.addr }).eq('id', app.id);
      toast(miss.length ? `저장했습니다. 필수 항목 ${miss.length}개가 비어 있습니다: ${miss.slice(0, 4).join(', ')}${miss.length > 4 ? ' 등' : ''}` : '저장했습니다.', !!miss.length);
      back();
    } catch (err) { fail(err); }
  };
}

// 고지사항 사전 확인 (모달)
function noticeDialog(app, doc) {
  const d = doc?.data || {};
  modal('가맹점모집인 등록 결격사유 확인', `<p class="hint">여신전문금융업법 제16조의3 제2항에 따라 다음 각 호에 해당하는 사항이 있는지 확인합니다.
    여기서 미리 확인한 뒤, <b>원본 고지사항 양식은 출력해서 자필로 체크하고 서명·날인</b>해 우편으로 보내 주세요.</p>
    <ol class="ob-q">${OB_NOTICE.map((q, i) => `<li><div>${esc(q)}</div><div class="ob-radios">${['예', '아니오'].map((o) =>
      `<label><input type="radio" name="q${i + 1}" value="${o}" required ${d[`q${i + 1}`] === o ? 'checked' : ''}> ${o}</label>`).join('')}</div></li>`).join('')}</ol>
    <p class="hint">"예"에 해당하면 가맹점모집인 등록이 어려울 수 있습니다. 해당 사항이 있으면 본사 담당자와 먼저 상의해 주세요.</p>`,
  async (v) => {
    const data = Object.fromEntries(OB_NOTICE.map((_, i) => [`q${i + 1}`, v[`q${i + 1}`]]));
    const r = doc ? await sb.from('onboard_docs').update({ data }).eq('id', doc.id) : await sb.from('onboard_docs').insert({ app_id: app.id, doc_key: 'notice', data });
    if (r.error) throw r.error;
    toast(noticeYes(data).some(Boolean) ? '"예" 항목이 있습니다. 본사 담당자와 상의해 주세요.' : '저장했습니다.', noticeYes(data).some(Boolean)); render();
  }, '저장', true);
}
function mailDialog(app, doc) {
  const d = doc?.data || {};
  modal('원본 서류 우편 발송', `<p class="hint">발송 목록의 서류를 모두 넣어 아래 주소로 보내 주세요.<br><b>${esc(obMailTo())}</b></p>
    <div class="row2"><label class="field"><span>발송일</span><input type="date" name="date" required value="${esc(d.date || new Date().toISOString().slice(0, 10))}"></label>
    <label class="field"><span>등기·택배 번호 <small>(선택)</small></span><input type="text" name="tracking" value="${esc(d.tracking || '')}"></label></div>
    <label class="field ob-check"><input type="checkbox" name="sent" value="1" required ${d.sent ? 'checked' : ''}> 발송 목록의 서류를 모두 넣어 보냈습니다.</label>`,
  async (v) => {
    const data = { sent: !!v.sent, date: v.date, tracking: v.tracking.trim() };
    const r = doc ? await sb.from('onboard_docs').update({ data }).eq('id', doc.id) : await sb.from('onboard_docs').insert({ app_id: app.id, doc_key: 'mail', data });
    if (r.error) throw r.error; toast('발송 정보를 저장했습니다.'); render();
  }, '저장');
}

// ---------- 신규 대리점 화면 ----------
async function viewOnboard(main) {
  obRep = (me.sales_rep || '').trim();
  let { data: app, error } = await sb.from('onboard_apps').select('*').eq('user_id', me.id).maybeSingle();
  if (error) throw error;
  if (!app) {
    const r = await sb.from('onboard_apps').insert({ user_id: me.id, company_name: me.requested_name || '', phone: me.phone || '', email: me.email || '' }).select('*').single();
    if (r.error) throw r.error; app = r.data;
  }
  const { types, docs, files } = await loadOnboard(app.id);
  const editable = ['draft', 'revise'].includes(app.status);
  const canFix = ['submitted', 'approved'].includes(app.status);   // 제출·검토 완료 뒤에도 카드에서 바로 [수정] → 작성 중으로 되돌리고 편집
  const fixBtn = (key, label = '수정') => canFix ? `<button class="btn small ${states.find((x) => x.t.key === key)?.hq === 'revise' ? 'primary' : ''}" data-fix="${key}">${label}</button>` : '';
  const infoDoc = docs.find((x) => x.doc_key === 'apply');
  if (st.obEdit === 'apply' && editable) return viewInfoEdit(main, app, infoDoc);
  const info = infoDoc?.data || {};
  if (app.status === 'draft' && app.submitted_at) app._reopened = true;
  const states = types.map((t) => ({ t, ...docState(t, docs, files, info) }));
  const S = Object.fromEntries(states.map((x) => [x.t.key, x]));
  const req = states.filter((x) => x.required);
  const ready = req.filter((x) => x.done).length;
  const canSubmit = editable && !!me.sales_manager_id && ready === req.length;
  const banner = {
    draft: app._reopened ? ['warn', `<b>수정 중입니다.</b> 고칠 부분을 고친 뒤 아래 <b>[본사에 제출]</b>을 다시 눌러 주세요.${app.hq_note ? `<div class="ob-note">${esc(app.hq_note)}</div>` : ''}`] : ['info', '① 기본 정보 입력 → ② 결격사유 확인 → ③ 서류 출력·날인 → ④ 사본 올리기 → ⑤ 원본 우편 발송 순서로 진행한 뒤 <b>제출</b>을 눌러 주세요. 입력한 내용은 자동으로 보관됩니다.'],
    revise: ['warn', `<b>본사에서 보완을 요청했습니다.</b>${app.hq_note ? `<div class="ob-note">${esc(app.hq_note)}</div>` : ''}표시된 서류를 고친 뒤 다시 제출해 주세요.`],
    submitted: ['ok', '제출이 완료됐습니다. <b>본사에서 서류와 우편 원본을 확인</b>하고 있습니다. 보완이 필요하면 이 화면에 안내됩니다.'],
    approved: ['ok', '서류 검토가 끝났습니다. <b>대리점 코드 발급</b>을 기다리고 있습니다. 코드가 나오면 파트너센터의 모든 메뉴를 이용할 수 있습니다.'],
  }[app.status] || ['info', ''];
  // 제출·검토 완료 뒤에도 고칠 수 있게: [수정하기] → 작성 중으로 되돌린 뒤 고쳐서 다시 제출
  const fixing = states.filter((x) => x.hq === 'revise');
  const reopen = ['submitted', 'approved'].includes(app.status)
    ? `<div class="ob-reopen ${fixing.length ? 'warn' : ''}"><div>${fixing.length ? `<b>보완이 필요한 서류가 ${fixing.length}건 있습니다</b> (${fixing.map((x) => esc(x.t.title)).join(', ')}). [수정하기]를 눌러 고친 뒤 다시 제출해 주세요.`
        : '제출한 내용에 고칠 부분이 있으면 [수정하기]를 눌러 주세요. 고친 뒤 <b>다시 제출</b>하면 본사가 다시 확인합니다.'}</div>
      <button class="btn small ${fixing.length ? 'primary' : ''}" id="obReopen">수정하기</button></div>` : '';
  const head = (x, ic, n) => `<div class="ob-doc-head"><span class="ob-num">${n}</span>
    <div class="ob-doc-t"><b>${esc(x.t.title)}</b> ${x.required ? '<span class="ob-req">필수</span>' : '<span class="ob-opt">선택</span>'}
      <div class="ob-desc">${esc(x.t.description)}</div></div>${docChip(x, editable)}</div>
    ${x.hq === 'revise' && x.doc?.revise_note ? `<div class="ob-note">보완 사유: ${esc(x.doc.revise_note)}</div>` : ''}`;
  const art = (x, n, body) => x ? `<article class="ob-doc ${x.hq === 'revise' ? 'rev' : ''}" data-k="${esc(x.t.key)}">${head(x, '', n)}<div class="ob-doc-body">${body}</div></article>` : '';
  const upBody = (x) => `${commonFilesHtml(x.files, editable)}${editable ? `<label class="btn small ob-up">＋ 파일 첨부<input type="file" multiple accept="image/*,.pdf" hidden data-up></label>` : fixBtn(x.t.key, '수정 (파일 바꾸기)')}`;
  const yes = noticeYes(S.notice?.doc?.data).filter(Boolean).length;
  const items = mailItems(info);

  main.innerHTML = `
    <section class="ob-hero">
      <div><h2>대리점 개설 신청</h2><p>${esc(app.company_name || me.requested_name || '')} · 신청번호 ${app.id}</p></div>
      ${stepper(app.status)}
    </section>
    <div class="ob-banner info">${me.sales_manager_id ? '영업담당자 · ' + esc(obRep) : '담당자 배정 대기 중입니다. 서류를 작성해 두고 배정 후 새로고침하여 제출하세요.'}</div>
    <div class="ob-banner ${banner[0]}">${banner[1]}</div>
    ${reopen}
    <div class="ob-progress"><div class="ob-bar"><i style="width:${req.length ? Math.round(ready / req.length * 100) : 0}%"></i></div>
      <span>필수 단계 <b>${ready}</b> / ${req.length}</span></div>

    <div class="ob-docs">
      ${art(S.apply, 1, `${S.apply.doc ? `<div class="ob-sum">${esc(info.corp_type || '')}사업자 · ${esc(info.agency || '')} · 대표 ${esc(info.rep || '')} · 연대보증인 ${esc(info.g_name || '-')}</div>` : ''}
        ${editable ? `<button class="btn ${S.apply.done ? '' : 'primary'} small" data-info>${S.apply.doc ? '내용 수정' : '작성하기'}</button>` : fixBtn('apply')}`)}
      ${art(S.notice, 2, `${S.notice.doc ? `<div class="ob-sum ${yes ? 'bad' : ''}">${yes ? `⚠ "예" ${yes}개 — 본사 담당자와 상의가 필요합니다.` : '7개 문항 모두 "아니오"'}</div>` : ''}
        ${editable ? `<button class="btn ${S.notice.done ? '' : 'primary'} small" data-notice>${S.notice.doc ? '다시 확인' : '확인하기'}</button>` : fixBtn('notice')}
        <button class="btn small" data-npdf>원본 양식(PDF) 출력</button>`)}
      <article class="ob-doc"><div class="ob-doc-head"><span class="ob-num">3</span><div class="ob-doc-t"><b>서류 자동 작성 · 출력</b>
          <div class="ob-desc">기본 정보가 원본 양식에 채워진 PDF를 내려받아 출력하고 날인합니다.</div></div></div>
        <div class="ob-doc-body">${S.apply.doc ? `<button class="btn small primary" data-pdf="all">전체 서류 한 번에 (인쇄용 PDF)</button>
          <button class="btn small" data-pdf="apply">개설 신청서</button>
          <button class="btn small" data-pdf="forms">계약서·신고서·서약서</button>
          <button class="btn small" data-guide>날인 가이드</button>
          <details class="ob-redo"><summary>서류별로 다시 받기 (잘못 출력한 서류만)</summary><div>${sealSteps(info).map((x) => `<button class="btn small" data-pdf="doc:${x.k}">${esc(x.t)} · ${x.n}부</button>`).join('')}</div></details>
          <ul class="ob-tips"><li>[전체 서류 한 번에]에는 계약서가 <b>보관용 부수만큼</b> 이미 들어 있습니다. 프린터는 <b>1부·단면</b>으로 인쇄하세요.</li>
            <li>계약서는 첫 장 <b>계인</b>, 모든 쪽 사이 <b>간인</b>, 서명란 <b>날인</b> 순서입니다. 자세한 위치는 날인 가이드를 보세요.</li>
            <li>개인 보안서약서는 대표자와 종업원 ${staffList(info).length || 1}명분이 들어 있습니다. 각자 서명·날인합니다.</li>
            <li>입금계좌 신고서의 &lt;신고인&gt; 칸과 인감 칸은 손으로 기재·날인합니다. 통장 인감과 같은 도장을 쓰세요.</li>
            ${info.doc_date ? '' : '<li>작성일을 비워 두어 날짜 칸이 빈칸입니다. 날인하는 날짜를 손으로 적어 주세요.</li>'}</ul>`
          : '<div class="muted">① 기본 정보를 먼저 저장하면 내려받을 수 있습니다.</div>'}</div></article>
      ${['biz_reg', 'bankbook', 'lease'].map((k, i) => S[k] && (k !== 'lease' || info.own === '임차' || S[k].files.length) ? art(S[k], `4-${i + 1}`, upBody(S[k])) : '').join('')}
      <div class="ob-banner warn ob-sens"><b>신분증·주민등록등본·인감증명서·재산세 과세증명서·법인 서류</b>는 개인정보 보호를 위해 파트너센터에 올리지 마세요. 아래 발송 목록에 따라 <b>우편으로만</b> 받습니다.</div>
      ${art(S.mail, 5, `<div class="ob-mail">${items.filter((x) => !x.group).length}종 · <b>${esc(obMailTo())}</b></div>
        ${S.mail.doc?.data?.sent ? `<div class="ob-sum">${esc(S.mail.doc.data.date || '')} 발송${S.mail.doc.data.tracking ? ` · 등기번호 ${esc(S.mail.doc.data.tracking)}` : ''}</div>` : ''}
        <button class="btn small" data-mlist ${S.apply.doc ? '' : 'disabled'}>발송 목록 출력 (동봉용)</button>
        ${editable ? `<button class="btn small ${S.mail.done ? '' : 'primary'}" data-mail>${S.mail.done ? '발송 정보 수정' : '발송했어요'}</button>` : fixBtn('mail')}`)}
    </div>

    ${editable ? `<div class="ob-submit"><div>${canSubmit ? '필수 단계가 모두 끝났습니다.' : `필수 단계 ${req.length - ready}개가 남았습니다: ${req.filter((x) => !x.done).map((x) => esc(x.t.title)).join(', ')}`}</div>
      <button class="btn primary" id="obSubmit" ${canSubmit ? '' : 'disabled'}>${app.status === 'revise' ? '보완 후 다시 제출' : '본사에 제출'}</button></div>` : ''}`;

  bindDownloads(main);
  bindMakeDocs(main, info, app);
  main.querySelectorAll('[data-rmfile]').forEach((b) => b.onclick = async () => {
    if (!confirm('이 첨부파일을 삭제할까요?')) return;
    await sb.storage.from(BUCKET).remove([b.dataset.path]);
    const { error: e } = await sb.from('onboard_files').delete().eq('id', b.dataset.rmfile); if (e) return fail(e);
    toast('삭제했습니다.'); render();
  });
  main.querySelectorAll('[data-up]').forEach((inp) => inp.onchange = async () => {
    const key = inp.closest('[data-k]').dataset.k, list = [...inp.files];
    if (list.some((x) => x.size > 20 * 1024 * 1024)) return toast('20MB 이하 파일만 올릴 수 있습니다.', true);
    try {
      for (const file of list) {
        const ext = (file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
        const path = `onboard/${app.id}/${crypto.randomUUID()}${ext}`;
        const { error: ue } = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream' }); if (ue) throw ue;
        const { error: fe } = await sb.from('onboard_files').insert({ app_id: app.id, doc_key: key, file_name: file.name, storage_path: path, size: file.size }); if (fe) throw fe;
      }
      const ex = docs.find((d) => d.doc_key === key);   // 첨부하면 '보완 필요' 표시가 풀리도록 기록 갱신
      if (ex) await sb.from('onboard_docs').update({ data: { ...ex.data, _touched: Date.now() } }).eq('id', ex.id);
      else await sb.from('onboard_docs').insert({ app_id: app.id, doc_key: key, data: { _touched: Date.now() } });
      toast('첨부했습니다.'); render();
    } catch (e) { fail(e); }
  });
  const on = (sel, fn) => main.querySelectorAll(sel).forEach((b) => b.onclick = fn);
  on('[data-info]', () => { st.obEdit = 'apply'; render(); });
  // 카드의 [수정]: 작성 중으로 되돌린 뒤 그 서류를 바로 열기
  main.querySelectorAll('[data-fix]').forEach((b) => b.onclick = async () => {
    if (!confirm(`${app.status === 'approved' ? '본사 검토가 끝난 신청입니다. ' : ''}수정하면 신청이 '작성 중'으로 돌아갑니다.\n고친 뒤 아래 [본사에 제출]을 다시 눌러야 본사가 확인합니다. 진행할까요?`)) return;
    const { data: done, error: e } = await sb.from('onboard_apps').update({ status: 'draft' }).eq('id', app.id).select('id');
    if (!e && !done?.length) return fail(new Error('수정으로 되돌리지 못했습니다. 본사 담당자에게 문의해 주세요.'));
    if (e) return fail(/진행 상태/.test(e.message) ? new Error('지금은 수정으로 되돌릴 수 없습니다. 본사 담당자에게 문의해 주세요.') : e);
    const k = b.dataset.fix;
    if (k === 'apply') { st.obEdit = 'apply'; return render(); }
    await render();
    if (k === 'notice') main.querySelector('[data-notice]')?.click();
    else if (k === 'mail') main.querySelector('[data-mail]')?.click();
    else toast('수정할 수 있습니다. 파일을 지우거나 새로 첨부한 뒤 다시 제출해 주세요.');
  });
  on('[data-notice]', () => noticeDialog(app, S.notice.doc));
  on('[data-mail]', () => mailDialog(app, S.mail.doc));
  const ro = main.querySelector('#obReopen');
  if (ro) ro.onclick = async () => {
    if (!confirm(`${app.status === 'approved' ? '본사 검토가 끝난 신청입니다. ' : ''}수정하려면 신청을 '작성 중'으로 되돌립니다.\n고친 뒤 [본사에 제출]을 다시 눌러야 본사가 확인합니다. 진행할까요?`)) return;
    const { data: done, error: e } = await sb.from('onboard_apps').update({ status: 'draft' }).eq('id', app.id).select('id');
    if (!e && !done?.length) return fail(new Error('수정으로 되돌리지 못했습니다. 본사 담당자에게 문의해 주세요.'));
    if (e) return fail(/진행 상태/.test(e.message) ? new Error('데이터베이스 변경(v22)이 아직 적용되지 않아 수정으로 되돌릴 수 없습니다. 본사 담당자에게 문의해 주세요.') : e);
    toast('수정할 수 있게 되었습니다. 고친 뒤 다시 제출해 주세요.'); render();
  };
  const sub = main.querySelector('#obSubmit');
  if (sub) sub.onclick = async () => {
    if (yes && !confirm('결격사유 확인에 "예" 항목이 있습니다. 그래도 제출할까요?')) return;
    if (!confirm('본사에 제출할까요? 제출 후에는 본사 검토가 끝날 때까지 수정할 수 없습니다.')) return;
    const { error: e } = await sb.from('onboard_apps').update({ status: 'submitted' }).eq('id', app.id);
    if (e) return fail(e); toast('제출했습니다.'); render();
  };
}

// ---------- 본사: 개설 신청 검토 ----------
async function viewOnboardAdmin(main) {
  if (st.obId) return viewOnboardDetail(main);
  // 신청서 + 서류 진행 상태 + 아직 시작 안 한 신규 대리점 가입자를 한꺼번에
  const [A, T, D, F, P] = await Promise.all([
    sb.from('onboard_apps').select('*').order('updated_at', { ascending: false }),
    sb.from('onboard_doc_types').select('*').eq('active', true).order('sort'),
    sb.from('onboard_docs').select('app_id,doc_key,status,data,updated_at'),
    sb.from('onboard_files').select('app_id,doc_key,created_at'),
    sb.from('profiles').select('id,email,contact_name,phone,requested_name,sales_rep,sales_manager_id,created_at,last_seen_at').eq('role', 'prospect'),
  ]);
  for (const r of [A, T, D]) if (r.error) throw r.error;
  const apps = A.data, types = T.data, docsAll = D.data || [], filesAll = F.data || [];
  const prof = new Map((P.data || []).map((x) => [x.id, x]));
  // 신청서별 진행률: 필수 서류 중 준비된 수, 남은 서류 이름, 마지막 작업 시각
  const prog = new Map(apps.map((a) => {
    const docs = docsAll.filter((d) => d.app_id === a.id), files = filesAll.filter((f) => f.app_id === a.id);
    const info = docs.find((d) => d.doc_key === 'apply')?.data || {};
    const sts = types.map((t) => ({ t, ...docState(t, docs, files, info) })).filter((x) => x.required);
    const done = sts.filter((x) => x.done).length;
    const last = [a.updated_at, ...docs.map((d) => d.updated_at), ...files.map((f) => f.created_at)].filter(Boolean).sort().pop();
    return [a.id, { done, total: sts.length, left: sts.filter((x) => !x.done).map((x) => x.t.title || x.t.key), last }];
  }));
  const notStarted = (P.data || []).filter((p) => !apps.some((a) => a.user_id === p.id)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const f = st.obFilter || 'active';
  const groups = { active: ['submitted', 'revise', 'approved', 'draft'], submitted: ['submitted'], revise: ['revise'], approved: ['approved'], draft: ['draft'], issued: ['issued'] };
  const list = f === 'none' ? [] : apps.filter((a) => groups[f].includes(a.status)).sort((a, b) => (a.status === 'submitted' ? 0 : 1) - (b.status === 'submitted' ? 0 : 1));
  const cnt = (k) => (k === 'none' ? notStarted.length : apps.filter((a) => groups[k].includes(a.status)).length);
  const ago = (t) => { if (!t) return '-'; const m = Math.floor((Date.now() - new Date(t)) / 60000); return m < 60 ? `${Math.max(m, 1)}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`; };
  const appRow = (a) => {
    const g = prog.get(a.id), u = prof.get(a.user_id) || {}, pct = g.total ? Math.round((g.done / g.total) * 100) : 0;
    return `<div class="item ob-row" data-ob="${a.id}">
      <span class="ob-chip ${a.status}">${OB_LABEL[a.status]}</span>
      <div class="grow"><div class="t">${esc(a.company_name || u.requested_name || '(상호 미입력)')}</div>
        <div class="meta"><span>대표 ${esc(a.ceo_name || u.contact_name || '-')}</span><span>${esc(a.phone || u.phone || '')}</span>${u.sales_rep ? `<span>영업 ${esc(u.sales_rep)}</span>` : ''}<span>신청번호 ${a.id}</span>${a.issued_code ? `<span>코드 ${esc(a.issued_code)}</span>` : ''}</div>
        ${a.status === 'issued' ? '' : `<div class="ob-pg"><div class="ob-pg-bar"><i style="width:${pct}%"></i></div><b>${g.done}/${g.total}</b><span class="muted small">${g.left.length ? `남은 서류: ${esc(g.left.slice(0, 4).join(', '))}${g.left.length > 4 ? ` 외 ${g.left.length - 4}` : ''}` : '필수 서류 모두 준비'}</span></div>`}</div>
      <div class="right"><div>${a.submitted_at ? '제출 ' + fmt(a.submitted_at).slice(0, 10) : '작성 중'}</div><small class="muted">마지막 작업 ${ago(g.last)}</small></div></div>`;
  };
  const noneRow = (p) => `<div class="item ob-row"><span class="ob-chip">시작 전</span>
      <div class="grow"><div class="t">${esc(p.requested_name || '(대리점명 미입력)')}</div>
        <div class="meta"><span>${esc(p.contact_name || '-')}</span><span>${esc(p.phone || '')}</span><span>${esc(p.email || '')}</span>${p.sales_rep ? `<span>영업 ${esc(p.sales_rep)}</span>` : ''}</div></div>
      <div class="right"><div>가입 ${fmt(p.created_at).slice(0, 10)}</div><small class="muted">최근 접속 ${ago(p.last_seen_at)}</small></div></div>`;
  main.innerHTML = `<div class="bar"><h2>대리점 개설 신청</h2><button class="btn primary" id="myLink">내 가입 링크 · QR</button>
      ${isSuper() ? '<button class="btn" id="assignNew">신규 배정·이관 (' + (P.data || []).filter(u => !u.sales_manager_id).length + '건 미배정)</button>' : ''}</div>
    <div class="chips" style="margin-bottom:12px;flex-wrap:wrap">${[['active', '진행 중'], ['draft', '작성 중'], ['submitted', '검토 대기'], ['revise', '보완 요청'], ['approved', '검토 완료'], ['issued', '코드 발급'], ['none', '가입만 함(시작 전)']]
      .map(([k, l]) => `<button class="chip ${f === k ? 'on' : ''}" data-of="${k}">${l} ${cnt(k)}</button>`).join('')}</div>
    <div class="card list">${f === 'none'
      ? (notStarted.length ? notStarted.map(noneRow).join('') : '<div class="empty">신규 대리점으로 가입하고 아직 서류를 시작하지 않은 사람이 없습니다.</div>')
      : list.length ? list.map(appRow).join('')
      : '<div class="empty">해당하는 신청이 없습니다. 신규 대리점은 가입 직후 서류를 작성할 수 있습니다.</div>'}</div>`;
  main.querySelector('#myLink').onclick = () => shareSales().catch(fail);
  if (isSuper()) main.querySelector('#assignNew').onclick = () => { st.tab='hqmap'; st.hmProspects=true; render(); };
  main.querySelectorAll('[data-of]').forEach((b) => b.onclick = () => { st.obFilter = b.dataset.of; render(); });
  main.querySelectorAll('[data-ob]').forEach((el) => el.onclick = () => { st.obId = Number(el.dataset.ob); render(); });
}

function infoTable(d) {
  const val = (f) => { const v = d[f.k]; return f.type === 'checks' ? (v || []).join(', ') : f.type === 'check' ? (v ? '예' : '아니오') : v || ''; };
  return OB_INFO.map((s) => {
    const fs = s.f.filter((f) => val(f) !== '' && !(f.type === 'check' && !d[f.k]));
    const rws = [s.rows, ...(s.rows2 || [])].filter(Boolean).map((r) => {
      const rr = (d[r.k] || []).filter((x) => Object.values(x).some(Boolean));
      return rr.length ? `<tr><th>${esc(r.l)}</th><td>${rr.map((x) => esc(r.cols.map(([k]) => x[k]).filter(Boolean).join(' / '))).join('<br>')}</td></tr>` : '';
    }).join('');
    return fs.length || rws ? `<tr class="g"><td colspan="2">${esc(s.t)}</td></tr>${fs.map((f) => `<tr><th>${esc(f.l)}</th><td>${esc(val(f)).replace(/\n/g, '<br>')}</td></tr>`).join('')}${rws}` : '';
  }).join('');
}

async function viewOnboardDetail(main) {
  const { data: app, error } = await sb.from('onboard_apps').select('*').eq('id', st.obId).maybeSingle();
  if (error) throw error;
  if (!app) { st.obId = null; return render(); }
  const { types, docs, files } = await loadOnboard(app.id);
  obRep = ((await sb.from('profiles').select('sales_rep').eq('id', app.user_id).maybeSingle()).data?.sales_rep || '').trim();
  if (st.obEdit === 'apply' && app.status !== 'issued') return viewInfoEdit(main, app, docs.find((x) => x.doc_key === 'apply'));
  const info = docs.find((x) => x.doc_key === 'apply')?.data || {};
  const states = types.map((t) => ({ t, ...docState(t, docs, files, info) }));
  const issued = app.status === 'issued';
  const rec = app.received || {};
  const items = mailItems(info).filter((x) => !x.group);
  const recN = items.filter((x) => rec[x.k]).length;
  const nd = docs.find((x) => x.doc_key === 'notice')?.data;
  const yes = noticeYes(nd);
  const body = (x) => {
    const k = x.t.key;
    if (k === 'apply') return x.doc ? `<details class="ob-det"><summary>입력 내용 보기 — ${esc(info.corp_type || '')}사업자 · 연대보증인 ${esc(info.g_name || '-')}</summary><table class="tbl ob-vals">${infoTable(info)}</table></details>
      <button class="btn small primary" data-pdf="all">개설 서류 전체 PDF (신청서·계약서·신고서·서약서)</button>
      ${!issued ? '<button class="btn small" data-hqedit>본사에서 직접 수정</button>' : ''}` : (!issued ? '<div class="muted">아직 작성하지 않았습니다.</div><button class="btn small" data-hqedit>본사에서 대신 작성</button>' : '<div class="muted">아직 작성하지 않았습니다.</div>');
    if (k === 'notice') return nd ? `<ol class="ob-q small">${OB_NOTICE.map((q, i) => `<li class="${yes[i] ? 'bad' : ''}"><div>${esc(q)}</div><b>${esc(nd[`q${i + 1}`] || '-')}</b></li>`).join('')}</ol>` : '<div class="muted">아직 확인하지 않았습니다.</div>';
    if (k === 'mail') return x.doc?.data?.sent ? `<div class="ob-sum">${esc(x.doc.data.date || '')} 발송${x.doc.data.tracking ? ` · 등기번호 ${esc(x.doc.data.tracking)}` : ''}</div>` : '<div class="muted">아직 발송 표시가 없습니다.</div>';
    return x.files.length ? commonFilesHtml(x.files) : '<div class="muted">첨부 없음</div>';
  };
  main.innerHTML = `
    <div class="bar"><button class="btn" id="back">← 목록</button><div class="grow"></div>
      ${!issued ? `<button class="btn small" id="revise">보완 요청</button>
        <button class="btn small" id="approve" ${app.status === 'approved' ? 'disabled' : ''}>검토 완료</button>
        <button class="btn small primary" id="issue" ${app.status === 'approved' ? '' : 'disabled'}>코드 발급</button>` : ''}</div>
    <section class="ob-hero admin"><div><h2>${esc(app.company_name || '(상호 미입력)')}</h2>
      <p>대표 ${esc(app.ceo_name || '-')} · ${esc(app.phone || '-')} · ${esc(app.email || '-')}<br>${esc(app.address || '')}</p>
      <p>신청번호 ${app.id} · 영업 ${esc(obRep || (issued ? "발급 완료" : "배정 대기"))} · <span class="ob-chip ${app.status}">${OB_LABEL[app.status]}</span>${app.issued_code ? ` · 발급 코드 <b>${esc(app.issued_code)}</b>` : ''} · 원본 수령 <b data-recn="b">${recN}/${items.length}</b></p></div>
      ${stepper(app.status)}</section>
    ${yes.some(Boolean) ? `<div class="ob-banner warn">⚠ <b>결격사유 확인에서 "예"로 답한 문항이 ${yes.filter(Boolean).length}개 있습니다.</b> 가맹점모집인 등록 가능 여부를 먼저 확인하세요.</div>` : ''}
    ${app.hq_note ? `<div class="ob-banner warn"><b>대리점에 전달한 안내</b><div class="ob-note">${esc(app.hq_note)}</div></div>` : ''}
    <div class="ob-docs">${states.filter((x) => x.required || x.files.length || x.doc).map((x) => `
      <article class="ob-doc ${x.hq === 'revise' ? 'rev' : ''}" data-k="${esc(x.t.key)}">
        <div class="ob-doc-head"><span class="ob-ic">${x.t.kind === 'form' ? '' : ''}</span>
          <div class="ob-doc-t"><b>${esc(x.t.title)}</b> ${x.required ? '<span class="ob-req">필수</span>' : '<span class="ob-opt">선택</span>'}</div>
          ${docChip(x, false)}</div>
        ${x.hq === 'revise' && x.doc?.revise_note ? `<div class="ob-note">보완 사유: ${esc(x.doc.revise_note)}</div>` : ''}
        <div class="ob-doc-body">${body(x)}
          ${!issued && (x.doc || x.files.length) ? `<div class="ob-acts"><button class="btn small" data-dok>✓ 확인</button><button class="btn small danger" data-drev>보완 요청</button></div>` : ''}
        </div></article>`).join('')}</div>

    <section class="card ob-recv"><div class="bar"><h3>원본 서류 수령 체크</h3><div class="grow"></div>
      <span class="muted" data-recn>${recN}/${items.length} 수령</span> <button class="btn small" data-mlistr>수령 현황 출력</button></div>
      ${!info.corp_type ? '<div class="muted">기본 정보가 없어 목록을 만들 수 없습니다.</div>' : `<table class="tbl ob-rtbl">${mailItems(info).map((x) => x.group ? `<tr class="g"><td colspan="4">${esc(x.group)}</td></tr>`
        : `<tr><td class="c"><input type="checkbox" data-rcv="${x.k}" ${rec[x.k] ? 'checked' : ''} ${issued ? 'disabled' : ''}></td><td>${esc(x.t)}${x.s ? ' <span class="ob-s">개인정보</span>' : ''}</td><td class="c">${x.n}부</td>
          <td class="muted">${rec[x.k] ? `${esc(rec[x.k].at || '')} ${esc(rec[x.k].by || '')}` : esc(x.note)}</td></tr>`).join('')}</table>`}
      <p class="hint">개인정보가 담긴 원본은 파트너센터에 스캔해 올리지 말고 기존 문서 보관 절차대로 보관하세요.</p></section>`;

  main.querySelector('#back').onclick = () => { st.obId = null; render(); };
  main.querySelectorAll('[data-hqedit]').forEach((b) => b.onclick = () => { st.obEdit = 'apply'; render(); });
  bindDownloads(main);
  bindMakeDocs(main, info, app);
  main.querySelectorAll('[data-mlistr]').forEach((b) => b.onclick = () => printMailList(info, app, rec));
  const recNote = {}; mailItems(info).forEach((x) => { if (!x.group) recNote[x.k] = x.note || ''; });
  main.querySelectorAll('[data-rcv]').forEach((c) => c.onchange = async () => {
    const k = c.dataset.rcv, cell = c.closest('tr').lastElementChild, r2 = { ...rec };
    if (c.checked) r2[k] = { at: new Date().toISOString().slice(0, 10), by: me.contact_name || me.email || '' }; else delete r2[k];
    c.disabled = true;
    const { error: e } = await sb.from('onboard_apps').update({ received: r2 }).eq('id', app.id);
    c.disabled = false;
    if (e) { c.checked = !c.checked; return fail(e); }
    if (c.checked) rec[k] = r2[k]; else delete rec[k];
    cell.textContent = rec[k] ? `${rec[k].at} ${rec[k].by}` : recNote[k];
    const n = items.filter((x) => rec[x.k]).length;
    main.querySelectorAll('[data-recn]').forEach((el) => { el.textContent = el.dataset.recn === 'b' ? `${n}/${items.length}` : `${n}/${items.length} 수령`; });
  });
  const setDoc = async (key, patch) => {
    const ex = docs.find((d) => d.doc_key === key);
    const r = ex ? await sb.from('onboard_docs').update(patch).eq('id', ex.id) : await sb.from('onboard_docs').insert({ app_id: app.id, doc_key: key, ...patch });
    if (r.error) throw r.error;
  };
  main.querySelectorAll('[data-dok]').forEach((b) => b.onclick = async () => {
    try { await setDoc(b.closest('[data-k]').dataset.k, { status: 'ok', revise_note: '' }); toast('확인 처리했습니다.'); render(); } catch (e) { fail(e); }
  });
  main.querySelectorAll('[data-drev]').forEach((b) => b.onclick = () => {
    const key = b.closest('[data-k]').dataset.k;
    modal('서류 보완 요청', `<label class="field"><span>보완 사유 <small>(대리점 화면에 그대로 보입니다)</small></span><textarea name="note" rows="3" required></textarea></label>`,
      async (v) => { await setDoc(key, { status: 'revise', revise_note: v.note.trim() }); toast('보완 요청을 표시했습니다. 위의 [보완 요청]으로 대리점에 돌려보내세요.'); render(); }, '저장');
  });
  const rv = main.querySelector('#revise');
  if (rv) rv.onclick = async () => {
    const { data: acc } = await sb.from('profiles').select('email,contact_name').eq('id', app.user_id).maybeSingle();
    const to = acc?.email || app.email || '';
    modal('대리점에 보완 요청', `<p class="hint">대리점이 다시 서류를 고쳐 제출할 수 있게 됩니다. 서류별 보완 사유도 함께 표시됩니다.</p>
    <label class="field"><span>전체 안내 <small>(선택)</small></span><textarea name="note" rows="3">${esc(app.hq_note || '')}</textarea></label>
    ${to ? `<label class="ob-mailchk"><input type="checkbox" name="mail" checked> 가입 메일 <b>${esc(to)}</b>로 보완 요청 메일 보내기 <small class="muted">(메일 프로그램에 내용이 채워져 열립니다)</small></label>` : '<p class="hint">가입 메일 주소가 없어 메일은 보낼 수 없습니다.</p>'}`,
    async (v, f) => {
      const { error: e } = await sb.from('onboard_apps').update({ status: 'revise', hq_note: v.note.trim() }).eq('id', app.id); if (e) throw e;
      if (to && f.querySelector('[name=mail]')?.checked) {
        const fixes = states.filter((x) => x.hq === 'revise').map((x) => `- ${x.t.title}${x.doc?.revise_note ? `: ${x.doc.revise_note}` : ''}`);
        const who = app.ceo_name || acc?.contact_name || '';
        const bodyTxt = [`${app.company_name || ''} ${who ? `${who} 대표님` : ''}, 안녕하세요.`.trim(), '한국정보통신(KICC) 채널영업2팀입니다.', '',
          '제출해 주신 대리점 개설 서류에 보완이 필요한 부분이 있어 안내드립니다.', '',
          ...(fixes.length ? ['[보완할 서류]', ...fixes, ''] : []), ...(v.note.trim() ? ['[안내 사항]', v.note.trim(), ''] : []),
          'KICC 파트너센터에 로그인하신 뒤 [개설 신청] 화면에서 수정해 다시 제출해 주세요.', location.origin + location.pathname, '',
          '감사합니다.', `${me.contact_name || ''} 드림`.trim()].join('\n');
        const subj = `[KICC 파트너센터] 대리점 개설 서류 보완 요청${app.company_name ? ` - ${app.company_name}` : ''}`;
        location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(bodyTxt)}`;
      }
      toast('보완 요청했습니다.'); render();
    }, '보완 요청');
  };
  const ap = main.querySelector('#approve');
  if (ap) ap.onclick = async () => {
    const rev = states.filter((x) => x.hq === 'revise');
    if (rev.length && !confirm(`'보완 필요'로 표시한 서류가 ${rev.length}건 있습니다 (${rev.map((x) => x.t.title).join(', ')}).\n보완을 받으려면 [보완 요청]을 눌러 대리점에 돌려보내야 합니다.\n그래도 검토 완료로 바꿀까요?`)) return;
    const missing = states.filter((x) => x.required && x.hq !== 'ok' && x.hq !== 'revise');
    if (missing.length && !confirm(`확인하지 않은 필수 항목이 ${missing.length}건 있습니다. 그래도 검토 완료로 바꿀까요?`)) return;
    const { error: e } = await sb.from('onboard_apps').update({ status: 'approved', hq_note: '' }).eq('id', app.id); if (e) return fail(e);
    toast('검토 완료로 바꿨습니다.'); render();
  };
  const is = main.querySelector('#issue');
  if (is) is.onclick = () => modal('대리점 코드 발급', `<p class="hint">발급하면 대리점이 등록되고, 이 계정은 <b>대표자</b> 권한으로 바뀌어 파트너센터의 모든 메뉴를 쓸 수 있습니다.</p>
    ${recN < items.length ? `<div class="ob-banner warn">원본 서류 ${items.length - recN}종을 아직 수령 체크하지 않았습니다.</div>` : ''}
    <div class="row2"><label class="field"><span>대리점 코드</span><input type="text" name="code" required inputmode="numeric"></label>
    <label class="field"><span>대리점명</span><input type="text" name="name" required value="${esc(app.company_name || '')}"></label></div>`,
    async (v) => {
      const { error: e } = await sb.rpc('issue_agency_code', { aid: app.id, acode: v.code.trim(), aname: v.name.trim() }); if (e) throw e;
      toast(`코드 ${v.code.trim()} 를 발급했습니다.`); boot();
    }, '코드 발급');
}

// =====================================================================
//  전자계약 (특약서) — 대리점: 등록한 날인 이미지로 온라인 날인 / 본사: 출력본에 실물 날인
// =====================================================================
const CT_ST = { draft: ['작성 중', 'gray'], sent: ['대리점 날인 대기', 'blue'], agency_signed: ['본사 날인 대기', 'orange'],
  completed: ['체결 완료', 'green'], rejected: ['수정 요청', 'red'], cancelled: ['취소', 'gray'] };
const CT_EV = { created: '계약서 작성', sent: '대리점에 날인 요청', viewed: '대리점 열람', signed: '대리점 동의·날인', rejected: '대리점 수정 요청',
  recalled: '본사 회수', completed: '본사 날인 · 체결 완료', cancelled: '계약 취소', resent: '수정 후 다시 요청' };
const SEAL_KINDS = ['사용인감', '법인인감', '대표자 도장', '대표자 서명'];
const SEAL_ST = { pending: ['승인 대기', 'orange'], approved: ['사용 가능', 'green'], rejected: ['반려', 'red'] };
const ctBadge = (s) => `<span class="ct-st ${CT_ST[s]?.[1] || 'gray'}">${CT_ST[s]?.[0] || s}</span>`;
const ctNo = (id) => `C-${String(id).padStart(5, '0')}`;
async function sha256(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf instanceof ArrayBuffer ? buf : buf.buffer ? buf : await buf.arrayBuffer());
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function getBytes(path) {
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error) throw new Error('파일을 불러오지 못했습니다.');
  return new Uint8Array(await data.arrayBuffer());
}
const myName = () => me.contact_name || me.email;

// 도장 사진 → 흰 배경 제거 + 여백 자르기 (PNG)
async function cleanSeal(file) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('이미지를 열 수 없습니다.')); i.src = URL.createObjectURL(file); });
  const k = Math.min(1, 900 / Math.max(img.width, img.height)), W = Math.round(img.width * k), H = Math.round(img.height * k);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H), p = d.data; let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let i = 0; i < p.length; i += 4) {
    const r = p[i], gg = p[i + 1], b = p[i + 2], light = (r + gg + b) / 3, sat = Math.max(r, gg, b) - Math.min(r, gg, b);
    let a = 255;
    if (light > 210 && sat < 45) a = 0;                                   // 흰 종이
    else if (light > 170 && sat < 30) a = Math.round(((210 - light) / 40) * 255); // 옅은 그림자
    p[i + 3] = Math.min(p[i + 3], a);
    if (p[i + 3] > 60) { const px = (i / 4) % W, py = Math.floor(i / 4 / W); if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
  }
  g.putImageData(d, 0, 0);
  if (x1 < 0) throw new Error('도장 모양을 찾지 못했습니다. 흰 종이에 찍은 도장을 밝은 곳에서 찍어 주세요.');
  const pad = 6, w = x1 - x0 + 1, h = y1 - y0 + 1, out = document.createElement('canvas');
  out.width = w + pad * 2; out.height = h + pad * 2;
  out.getContext('2d').drawImage(c, x0, y0, w, h, pad, pad, w, h);
  return new Promise((res) => out.toBlob(res, 'image/png'));
}

// 계인·간인 자동 위치 (PDF 좌표, pt). 종이 계약서 방식을 그대로 옮김: 도장 하나를 두 장의 경계에 반씩
//  · 계인: 첫 장 왼쪽 끝·오른쪽 끝(같은 높이, 대리점=을 자리라 가운데보다 아래)에 반쪽씩 → 출력한 2부를 옆으로 맞대면 하나의 도장
//  · 간인: 쪽 경계마다 앞 장 아래 끝 + 다음 장 위 끝(같은 가로 위치, 대리점=을 자리라 오른쪽)에 반쪽씩 → 쪽을 위아래로 맞대면 하나의 도장
function ctAutoMarks(sizes, on, w = 57) {
  if (!on || !sizes || sizes.length < 2) return [];
  const n = sizes.length - 1, s1 = sizes[1], gy = Math.round(s1.h * 0.42);
  const out = [{ t: '계인', p: 1, x: 0, y: gy, w }, { t: '계인', p: 1, x: Math.round(s1.w), y: gy, w }];
  for (let p = 1; p < n; p++) {
    out.push({ t: '간인', p, x: Math.round(sizes[p].w * 0.62), y: 0, w });
    out.push({ t: '간인', p: p + 1, x: Math.round(sizes[p + 1].w * 0.62), y: Math.round(sizes[p + 1].h), w });
  }
  return out;
}
function ctMarkSummary(marks = []) {
  const k = (t) => marks.filter((m) => (m.t || '날인') === t);
  const sign = k('날인'), gy = k('계인').length, gn = Math.ceil(k('간인').length / 2);
  return [sign.length ? `서명란 ${sign.length}곳(${[...new Set(sign.map((m) => m.p))].join(', ')}쪽)` : '',
    gy ? '계인 1곳(첫 장 좌우 끝에 반씩)' : '', gn ? `간인 ${gn}곳(쪽 경계마다 반씩)` : ''].filter(Boolean).join(' · ');
}

// 서명란 자동 찾기: 문서에서 "(인)"·"(서명)"·"(날인)" 자리를 찾고, 가장 가까운 당사자 표시("을"·대리점명 vs "갑"·한국정보통신)로 대리점 쪽만 고른다
function ctFindSignSpots(pages, agName) {
  const core = String(agName || '').replace(/㈜|\(주\)|주식회사/g, '').trim();
  const spots = [], keys = [];
  const KEY = [[/(^|[\s"“'‘(\[「<])(을)(?=[\s"”'’)\]」>:：,]|$)/g, 'ag'], [/(^|[\s"“'‘(\[「<])(갑)(?=[\s"”'’)\]」>:：,]|$)/g, 'hq'],
    [/한국정보통신|KICC/g, 'hq'], [/대리점/g, 'ag']];
  if (core.length >= 2) KEY.push([new RegExp(core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'ag']);
  for (let n = 1; n < pages.length; n++) {
    const items = (pages[n] || []).slice().sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    for (const it of items) {
      const ln = lines.find((l) => Math.abs(l.y - it.y) < Math.max(2, it.size * 0.45));
      if (ln) ln.items.push(it); else lines.push({ y: it.y, size: it.size, items: [it] });
    }
    for (const ln of lines) {
      ln.items.sort((a, b) => a.x - b.x);
      let txt = '', pos = [], prevEnd = null;
      for (const it of ln.items) {
        if (prevEnd !== null && it.x - prevEnd > it.size * 0.25) { txt += ' '; pos.push(null); }
        const chars = [...it.str];
        chars.forEach((ch, k) => { txt += ch; pos.push(it.x + (it.w * (k + 0.5)) / chars.length); });
        prevEnd = it.x + it.w;
      }
      const at = (i) => { for (let j = i; j < pos.length; j++) if (pos[j] != null) return pos[j]; return pos[pos.length - 1]; };
      for (const m of txt.matchAll(/\(\s*(인|印|서명|날인|직인|서명\s*또는\s*인|서명\s*또는\s*날인)\s*\)/g)) {
        const x = (at(m.index) + at(m.index + m[0].length - 1)) / 2;
        spots.push({ p: n, x: Math.round(x), y: Math.round(ln.y + ln.size * 0.35), size: ln.size });
      }
      for (const [re, side] of KEY) for (const m of txt.matchAll(re)) {
        const i = m.index + (m[1] ? m[1].length : 0);
        keys.push({ p: n, x: at(i), y: ln.y, side });
      }
    }
  }
  // 각 서명란에서 위·왼쪽으로 가장 가까운 당사자 표시를 찾는다
  const judged = spots.map((s) => {
    let best = null, bd = Infinity;
    for (const k of keys) {
      if (k.p !== s.p || k.y < s.y - s.size * 1.5 || k.y > s.y + 220) continue;
      const dx = k.x > s.x + 20 ? (k.x - s.x) * 3 : s.x - k.x, dy = k.y - s.y;
      const d = Math.hypot(dx, dy * 1.4);
      if (d < bd) { bd = d; best = k; }
    }
    return { ...s, side: best?.side || null };
  });
  let mine = judged.filter((s) => s.side === 'ag');
  if (!mine.length && judged.length && judged.every((s) => !s.side)) mine = [judged[judged.length - 1]]; // 표시가 전혀 없으면 마지막 서명란
  return { all: judged, mine };
}

// PDF 쪽들을 그리고(날인 위치 표시) 클릭 처리
async function ctRenderPages(box, bytes, marks, { onPageClick, onMarkClick, sealUrl } = {}) {
  const V = await import('./viewer.js?v=a744490');
  const doc = await V.loadPdfBytes(bytes.slice());
  box.innerHTML = '';
  const width = Math.min(760, box.clientWidth || 760);
  const sizes = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const wrap = document.createElement('div'); wrap.className = 'ct-pg';
    const cv = document.createElement('canvas'); wrap.appendChild(cv);
    const lab = document.createElement('div'); lab.className = 'ct-pgno'; lab.textContent = `${n} / ${doc.numPages}쪽`; wrap.appendChild(lab);
    box.appendChild(wrap);
    const sz = await V.renderPdfPage(doc, n, cv, width); sizes[n] = sz;
    const s = width / sz.w;
    marks.forEach((m, i) => {
      if (m.p !== n) return;
      const el = document.createElement('div'); el.className = 'ct-mark' + (sealUrl ? ' seal' : '') + (m.t ? ' auto' : '');
      Object.assign(el.style, { left: `${(m.x - m.w / 2) * s}px`, top: `${(sz.h - m.y - m.w / 2) * s}px`, width: `${m.w * s}px`, height: `${m.w * s}px` });
      el.innerHTML = sealUrl ? `<img src="${esc(sealUrl)}" alt="">` : `<span>${m.t ? `대리점<br>${esc(m.t)}` : '대리점<br>날인'}</span>`;
      if (m.t) el.title = m.t === '계인' ? '계인 — 첫 장 좌우 끝에 반씩 (자동)' : '간인 — 쪽 경계에 반씩 (자동)';
      if (onMarkClick) el.onclick = (e) => { e.stopPropagation(); if (!m.t) onMarkClick(i); };
      wrap.appendChild(el);
    });
    if (onPageClick) wrap.onclick = (e) => {
      const r = cv.getBoundingClientRect();
      onPageClick({ p: n, x: Math.round((e.clientX - r.left) / s), y: Math.round(sz.h - (e.clientY - r.top) / s) });
    };
  }
  return { pages: doc.numPages, sizes };
}

async function viewContracts(main) {
  const { error: te } = await sb.from('contracts').select('id', { head: true, count: 'exact' }).limit(1);
  if (te && /contracts|schema cache|does not exist/i.test(te.message || '')) {
    main.innerHTML = `<div class="empty"><b>전자계약 데이터베이스가 아직 준비되지 않았습니다.</b><br>${isAdmin()
      ? '데이터베이스 변경이 반영되면 자동으로 열립니다. GitHub Actions의 [데이터베이스 변경 자동 반영] 결과를 확인해 주세요.' : '본사에서 준비 중입니다. 잠시 후 다시 확인해 주세요.'}</div>`;
    return;
  }
  if (isAdmin() && st.ctEdit) return ctEditView(main);
  if (st.ctId) return ctDetailView(main);
  return isAdmin() ? ctListHq(main) : ctListAgency(main);
}

function ctRows(list) {
  if (!list.length) return '<div class="empty">계약이 없습니다.</div>';
  return `<div class="ct-list">${list.map((c) => `<button class="ct-row" data-ct="${c.id}">
    <div class="ct-r1">${ctBadge(c.status)}<b>${esc(c.title)}</b></div>
    <div class="ct-r2 muted">${ctNo(c.id)} · ${esc(c.kind)}${isAdmin() ? ` · ${esc(c.agency_code)} ${esc(agencyName(c.agency_code))}` : ''} · ${fmt(c.updated_at).slice(0, 10)}</div></button>`).join('')}</div>`;
}
function bindCtRows(root) { root.querySelectorAll('[data-ct]').forEach((b) => b.onclick = () => { st.ctId = Number(b.dataset.ct); window.scrollTo(0, 0); render(); }); }

// ---------- 본사: 목록 + 날인 이미지 승인 ----------
async function ctListHq(main) {
  const [{ data: list, error }, { data: seals }] = await Promise.all([
    sb.from('contracts').select('id,agency_code,title,kind,status,updated_at').order('updated_at', { ascending: false }),
    sb.from('agency_seals').select('*').order('registered_at', { ascending: false })]);
  if (error) throw error;
  const groups = { todo: (c) => ['agency_signed', 'rejected', 'draft'].includes(c.status), sent: (c) => c.status === 'sent',
    done: (c) => c.status === 'completed', all: () => true };
  const cnt = (k) => list.filter(groups[k]).length;
  // 처음 열 때: 처리할 일이 없으면 진행 중(대리점 날인 대기) → 전체 순으로 내용이 있는 탭을 보여 줌
  const f = st.ctFilter || (cnt('todo') ? 'todo' : cnt('sent') ? 'sent' : 'all');
  const shown = list.filter(groups[f]);
  const pend = (seals || []).filter((s) => s.status === 'pending');
  main.innerHTML = `<div class="ct">
    <div class="lib-head"><h2>전자계약</h2><button class="btn primary" id="ctNew">+ 새 계약 (PDF 올리기)</button>
      <p class="muted">대리점은 등록한 날인 이미지로 온라인 날인하고, 본사는 날인본을 출력해 실물 도장을 찍은 뒤 스캔본을 올리면 체결이 끝납니다.</p></div>
    ${pend.length ? `<section class="card ct-sealq"><h3>날인 이미지 승인 대기 ${pend.length}건</h3>
      <p class="hint">대리점에서 우편으로 보낸 <b>전자날인 사용 동의서</b> 원본(법인인감 날인·인감증명서 첨부)을 받은 뒤 승인하세요.</p>
      <div class="ct-seals">${pend.map((s) => `<div class="ct-seal" data-seal="${esc(s.agency_code)}"><div class="ct-sealimg"><img data-src="${esc(s.image_path)}" alt=""></div>
        <div><b>${esc(s.agency_code)} ${esc(agencyName(s.agency_code))}</b><div class="muted">${esc(s.kind)} · ${esc(s.registered_name || '')} · ${fmt(s.registered_at)}</div>
        <div class="ct-btns"><button class="btn small primary" data-sok="${esc(s.agency_code)}">동의서 받음 · 승인</button><button class="btn small" data-sno="${esc(s.agency_code)}">반려</button></div></div></div>`).join('')}</div></section>` : ''}
    <div class="chips ct-chips">${[['todo', '처리할 일'], ['sent', '대리점 날인 대기'], ['done', '체결 완료'], ['all', '전체']].map(([k, l]) =>
      `<button class="chip ${f === k ? 'on' : ''}" data-cf="${k}">${l} ${cnt(k)}</button>`).join('')}</div>
    ${shown.length || !list.length ? ctRows(shown) : `<div class="empty">${{ todo: '지금 처리할 계약은 없습니다.', sent: '대리점 날인을 기다리는 계약이 없습니다.', done: '아직 체결 완료된 계약이 없습니다.' }[f] || '계약이 없습니다.'}</div>`}
    ${(seals || []).some((s) => s.status !== 'pending') ? `<details class="ct-allseals"><summary>등록된 날인 이미지 전체 보기</summary><div class="ct-seals">${(seals || []).filter((s) => s.status !== 'pending').map((s) =>
      `<div class="ct-seal"><div class="ct-sealimg"><img data-src="${esc(s.image_path)}" alt=""></div><div><b>${esc(s.agency_code)} ${esc(agencyName(s.agency_code))}</b>
      <div class="muted">${esc(s.kind)} · <span class="ct-st ${SEAL_ST[s.status][1]}">${SEAL_ST[s.status][0]}</span>${s.approved_at ? ` · 승인 ${fmt(s.approved_at).slice(0, 10)} ${esc(s.approved_by || '')}` : ''}</div></div></div>`).join('')}</div></details>` : ''}
  </div>`;
  main.querySelectorAll('img[data-src]').forEach(async (im) => { im.src = await signedUrl(im.dataset.src); });
  main.querySelector('#ctNew').onclick = () => { st.ctEdit = 'new'; render(); };
  main.querySelectorAll('[data-cf]').forEach((b) => b.onclick = () => { st.ctFilter = b.dataset.cf; render(); });
  bindCtRows(main);
  main.querySelectorAll('[data-sok]').forEach((b) => b.onclick = async () => {
    if (!confirm(`${agencyName(b.dataset.sok)}의 동의서 원본을 받으셨나요?\n승인하면 이 이미지로 전자계약 날인이 가능해집니다.`)) return;
    const now = new Date().toISOString();
    const { error: e } = await sb.from('agency_seals').update({ status: 'approved', consent_at: now, approved_at: now, approved_by: myName(), note: null }).eq('agency_code', b.dataset.sok);
    if (e) return fail(e); toast('승인했습니다.'); render();
  });
  main.querySelectorAll('[data-sno]').forEach((b) => b.onclick = () => modal('날인 이미지 반려', '<label class="field"><span>사유 (대리점에 표시)</span><textarea name="note" rows="3" required placeholder="예) 도장이 흐려서 다시 찍어 올려 주세요."></textarea></label>', async (v) => {
    const { error: e } = await sb.from('agency_seals').update({ status: 'rejected', note: v.note }).eq('agency_code', b.dataset.sno);
    if (e) throw e; toast('반려했습니다.'); render();
  }, '반려'));
}

// ---------- 본사: 계약 작성·수정 (PDF + 날인 위치) ----------
async function ctEditView(main) {
  let c = null;
  if (st.ctEdit !== 'new') {
    const { data } = await sb.from('contracts').select('*').eq('id', st.ctEdit).maybeSingle(); c = data;
    if (!c || !['draft', 'rejected', 'sent'].includes(c.status)) { st.ctEdit = null; return render(); }
  }
  const mine = agencies;
  // marks: 사용자가 누른 서명란 날인만. 계인·간인(t 표시)은 쪽 크기로 자동 계산
  let bytes = c ? await getBytes(c.src_path) : null, newFile = null, marks = c ? c.marks.filter((m) => !m.t) : [], sizes = [];
  main.innerHTML = `<div class="ct">
    <div class="crumbs"><a href="#" id="ctBack">전자계약</a> › <span>${c ? `${ctNo(c.id)} 수정` : '새 계약'}</span></div>
    <div class="ct-edit">
      <form class="card ct-form" id="ctf">
        <label class="field"><span>대리점</span>${c ? `<input value="${esc(c.agency_code)} ${esc(agencyName(c.agency_code))}" disabled>` :
          `<select name="agency_code" class="ag-search" required><option value="">선택하세요</option>${mine.map((a) => `<option value="${esc(a.code)}">${esc(a.code)} · ${esc(a.name)}</option>`).join('')}</select>`}</label>
        <label class="field"><span>종류</span><select name="kind">${['특약서', '변경 합의서', '부속 합의서', '기타'].map((k) => `<option ${c?.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
        <label class="field"><span>계약명</span><input name="title" required maxlength="120" value="${esc(c?.title || '')}" placeholder="예) 2027년 수수료 특약서"></label>
        <label class="field"><span>대리점 안내 문구 (선택)</span><textarea name="memo" rows="3" placeholder="예) 12월 정산부터 적용되는 특약입니다.">${esc(c?.memo || '')}</textarea></label>
        <label class="field"><span>계약서 PDF ${c ? '(바꿀 때만)' : ''}</span><input type="file" id="ctFile" accept="application/pdf,.pdf" ${c ? '' : 'required'}></label>
        <div class="ct-markinfo"><div class="ct-mkhead"><b>서명란 날인 <span id="mkCnt">${marks.length}</span>곳</b><button type="button" class="btn small" id="mkFind">서명란 자동 찾기</button></div>
          <p class="hint">PDF를 올리면 대리점 쪽 서명란 “(인)” 자리를 자동으로 찾아 표시합니다. 잘못 잡힌 표시는 눌러서 지우고, 빠진 곳은 문서에서 직접 누르면 추가됩니다.</p>
          <label class="ct-auto"><input type="checkbox" id="mkAuto" checked> 계인·간인 자동으로 찍기
            <small>계인: 첫 장 좌우 끝에 반씩(2부를 옆으로 맞대면 하나) · 간인: 쪽 경계마다 앞 장 아래·다음 장 위에 반씩 — <span id="mkAutoCnt"></span></small></label>
          <label class="field inline"><span>도장 크기</span><select id="mkSize">${[[42, '작게 (1.5cm)'], [57, '보통 (2cm)'], [71, '크게 (2.5cm)']].map(([v, l]) => `<option value="${v}" ${v === 57 ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
        ${c?.status === 'rejected' && c.reject_reason ? `<div class="ct-warn"><b>대리점 수정 요청</b><br>${esc(c.reject_reason)}</div>` : ''}
        <div class="ct-btns"><button type="button" class="btn" id="ctSave">임시 저장</button><button class="btn primary" id="ctSend">대리점에 날인 요청</button></div>
      </form>
      <div class="ct-doc" id="ctDoc">${bytes ? '' : '<div class="empty">계약서 PDF를 선택하면 여기에 표시됩니다.</div>'}</div>
    </div></div>`;
  const docBox = main.querySelector('#ctDoc'), f = main.querySelector('#ctf');
  main.querySelector('#ctBack').onclick = (e) => { e.preventDefault(); st.ctEdit = null; render(); };
  const autoMarks = () => ctAutoMarks(sizes, main.querySelector('#mkAuto').checked, Number(main.querySelector('#mkSize').value));
  const redraw = async () => {
    main.querySelector('#mkCnt').textContent = marks.length;
    if (!bytes) { main.querySelector('#mkAutoCnt').textContent = ''; return; }
    const y = window.scrollY;
    const draw = () => ctRenderPages(docBox, bytes, [...marks, ...autoMarks()], {
      onPageClick: (pt) => { const w = Number(main.querySelector('#mkSize').value); marks.push({ ...pt, w }); redraw(); },
      onMarkClick: (i) => { marks.splice(i, 1); redraw(); } });
    const r = await draw();
    if (!sizes.length) { sizes = r.sizes; await draw(); } // 첫 표시 때 쪽 크기를 알고 나서 자동 위치 다시 그림
    const a = autoMarks();
    main.querySelector('#mkAutoCnt').textContent = main.querySelector('#mkAuto').checked
      ? (a.length ? ctMarkSummary(a) : '') : '사용 안 함';
    window.scrollTo(0, y);
  };
  const findSign = async (auto) => {
    if (!bytes) return toast('계약서 PDF를 먼저 선택하세요.', true);
    const V = await import('./viewer.js?v=a744490');
    const code = c?.agency_code || f.querySelector('[name=agency_code]')?.value;
    const r = ctFindSignSpots(await V.pdfTextItems(await V.loadPdfBytes(bytes.slice())), code ? agencyName(code) : '');
    if (!r.mine.length) return toast(auto ? '서명란 “(인)”을 자동으로 찾지 못했습니다. 문서에서 도장 자리를 직접 눌러 주세요.' : '서명란 “(인)”을 찾지 못했습니다. 문서에서 직접 눌러 지정해 주세요.', true);
    const w = Number(main.querySelector('#mkSize').value);
    marks = r.mine.map((m) => ({ p: m.p, x: m.x, y: m.y, w }));
    toast(`서명란 ${r.all.length}곳 중 대리점 쪽 ${r.mine.length}곳을 표시했습니다. 위치를 확인해 주세요.`);
    await redraw();
  };
  main.querySelector('#mkFind').onclick = () => findSign(false).catch(fail);
  f.querySelector('[name=agency_code]')?.addEventListener('change', () => { if (bytes) findSign(true).catch(() => {}); });
  main.querySelector('#mkAuto').onchange = redraw;
  main.querySelector('#mkSize').onchange = redraw;
  main.querySelector('#ctFile').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    if (!PDF_EXT.test(file.name)) { toast('PDF 파일만 올릴 수 있습니다.', true); e.target.value = ''; return; }
    newFile = file; bytes = new Uint8Array(await file.arrayBuffer()); marks = []; sizes = []; await redraw();
    await findSign(true).catch(() => {});
  };
  await redraw();
  if (bytes && !marks.length) await findSign(true).catch(() => {}); // 서명란이 비어 있으면 자동으로 찾아 둠
  const save = async (send) => {
    const v = form(f);
    if (!c && !v.agency_code) throw new Error('대리점을 선택하세요.');
    if (!v.title.trim()) throw new Error('계약명을 입력하세요.');
    if (!bytes) throw new Error('계약서 PDF를 선택하세요.');
    if (send && !marks.length) throw new Error('서명란 날인 위치를 1곳 이상 지정하세요.');
    const code = c?.agency_code || v.agency_code;
    if (send) { // 메뉴 권한에서 전자계약을 꺼 둔 대리점이면 보내도 볼 수 없음
      const { data: mo } = await sb.from('agency_menus').select('hidden').eq('agency_code', code).maybeSingle();
      if ((mo?.hidden || []).includes('contracts')) throw new Error(`${code} ${agencyName(code)}은(는) 메뉴 권한에서 전자계약이 꺼져 있어 대리점이 볼 수 없습니다. [메뉴 권한]에서 켠 뒤 보내 주세요.`);
    }
    const row = { title: v.title.trim(), kind: v.kind, memo: v.memo.trim() || null, marks: [...marks, ...autoMarks()] };
    if (newFile) {
      const path = `${code}/contracts/${crypto.randomUUID()}_src.pdf`;
      const { error: ue } = await sb.storage.from(BUCKET).upload(path, newFile, { contentType: 'application/pdf' }); if (ue) throw ue;
      Object.assign(row, { src_path: path, src_name: newFile.name, src_hash: await sha256(bytes) });
    }
    if (send) Object.assign(row, { status: 'sent', reject_reason: null });
    let id = c?.id;
    if (c) { const { error: e } = await sb.from('contracts').update(row).eq('id', c.id); if (e) throw e; }
    else {
      const { data, error: e } = await sb.from('contracts').insert({ ...row, agency_code: code, status: send ? 'sent' : 'draft' }).select('id').single(); if (e) throw e;
      id = data.id; await sb.from('contract_events').insert({ contract_id: id, action: 'created' });
    }
    if (send) await sb.from('contract_events').insert({ contract_id: id, action: c && c.status !== 'draft' ? 'resent' : 'sent' });
    toast(send ? '대리점에 날인을 요청했습니다.' : '저장했습니다.');
    Object.assign(st, { ctEdit: null, ctId: id }); render();
  };
  const run = (send) => async (e) => { e.preventDefault(); const b = e.target; b.disabled = true; try { await save(send); } catch (err) { fail(err); b.disabled = false; } };
  main.querySelector('#ctSave').onclick = run(false);
  main.querySelector('#ctSend').onclick = run(true);
}

// ---------- 대리점: 목록 + 날인 이미지 ----------
async function ctListAgency(main) {
  const code = me.agency_code;
  const [{ data: list, error }, { data: seal }] = await Promise.all([
    sb.from('contracts').select('id,agency_code,title,kind,status,updated_at').order('updated_at', { ascending: false }),
    sb.from('agency_seals').select('*').eq('agency_code', code).maybeSingle()]);
  if (error) throw error;
  const todo = list.filter((c) => c.status === 'sent'), rest = list.filter((c) => c.status !== 'sent');
  main.innerHTML = `<div class="ct">
    <div class="lib-head"><h2>전자계약</h2><p class="muted">본사가 보낸 특약서 등을 확인하고, 등록한 날인 이미지로 온라인 날인합니다.</p></div>
    ${todo.length ? `<h3 class="section-title">날인할 계약 ${todo.length}건</h3>${ctRows(todo)}` : ''}
    <section class="card ct-sealcard">${ctSealCard(seal)}</section>
    <h3 class="section-title">계약 내역</h3>${ctRows(rest)}
  </div>`;
  bindCtRows(main); bindSealCard(main, seal);
}
function ctSealCard(seal) {
  const s = seal?.status;
  return `<div class="ct-sealhead"><div class="ct-sealimg big">${seal ? '<img id="sealImg" alt="">' : '<span class="muted">미등록</span>'}</div>
    <div class="ct-sealtxt"><h3>우리 대리점 날인 이미지 ${seal ? `<span class="ct-st ${SEAL_ST[s][1]}">${SEAL_ST[s][0]}</span>` : ''}</h3>
      ${!seal ? '<p>전자계약에 쓸 도장(사용인감 등)을 흰 종이에 찍어 사진으로 올려 주세요. 배경은 자동으로 지워집니다.</p>'
        : s === 'pending' ? `<p><b>동의서 원본을 우편으로 보내 주세요.</b> 본사가 받으면 승인되고, 그때부터 온라인 날인이 가능합니다.</p>`
        : s === 'rejected' ? `<p class="ct-warn">반려 사유: ${esc(seal.note || '-')}<br>도장을 다시 올려 주세요.</p>`
        : `<p>${esc(seal.kind)} · ${fmt(seal.approved_at).slice(0, 10)} 승인. 이 이미지로 날인합니다.</p>`}
      <ol class="ct-steps"><li class="${seal ? 'done' : 'now'}">도장 이미지 등록</li><li class="${s === 'approved' ? 'done' : seal ? 'now' : ''}">동의서 출력·법인인감 날인 후 우편 발송</li><li class="${s === 'approved' ? 'done' : ''}">본사 승인 → 온라인 날인 가능</li></ol>
      <div class="ct-btns"><button class="btn small ${seal ? '' : 'primary'}" id="sealUp">${seal ? '도장 다시 올리기' : '도장 이미지 등록'}</button>
        ${seal && s !== 'rejected' ? '<button class="btn small primary" id="consentPdf">전자날인 사용 동의서 (PDF)</button>' : ''}</div></div></div>`;
}
function bindSealCard(root, seal) {
  if (seal && root.querySelector('#sealImg')) signedUrl(seal.image_path).then((u) => { root.querySelector('#sealImg').src = u; });
  root.querySelector('#sealUp').onclick = () => {
    let blob = null;
    const w = modal('도장 이미지 등록', `<p class="hint">흰 종이에 도장을 선명하게 찍고, 그림자 없이 위에서 찍은 사진을 올려 주세요. 이미 배경이 없는 PNG 파일도 됩니다.</p>
      <label class="field"><span>종류</span><select name="kind">${SEAL_KINDS.map((k) => `<option>${k}</option>`).join('')}</select></label>
      <label class="field"><span>사진 / 이미지</span><input type="file" id="sealFile" accept="image/*" required></label>
      <div class="ct-sealprev" id="sealPrev"><span class="muted">미리보기</span></div>
      ${seal?.status === 'approved' ? '<p class="ct-warn">다시 올리면 본사 승인 전까지 온라인 날인을 할 수 없습니다.</p>' : ''}`, async (v) => {
      if (!blob) throw new Error('도장 사진을 선택하세요.');
      const path = `${me.agency_code}/seal/${crypto.randomUUID()}.png`;
      const { error: ue } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/png' }); if (ue) throw ue;
      const { error: re } = await sb.rpc('seal_register', { p_path: path, p_kind: v.kind }); if (re) throw re;
      toast('등록했습니다. 동의서를 출력해 우편으로 보내 주세요.'); render();
    }, '등록');
    w.querySelector('#sealFile').onchange = async (e) => {
      const file = e.target.files[0]; if (!file) return;
      const prev = w.querySelector('#sealPrev');
      try { blob = await cleanSeal(file); prev.innerHTML = `<img src="${URL.createObjectURL(blob)}" alt="">`; }
      catch (err) { blob = null; prev.innerHTML = `<span class="ct-warn">${esc(err.message)}</span>`; }
    };
  };
  const cp = root.querySelector('#consentPdf'); if (cp) cp.onclick = async () => {
    cp.disabled = true;
    try { const bytes = await consentPdf(seal); saveBlob(new Blob([bytes], { type: 'application/pdf' }), `전자날인_사용_동의서_${agencyName(me.agency_code)}.pdf`); }
    catch (e) { fail(e); } finally { cp.disabled = false; }
  };
}

// 텍스트 줄바꿈 (pdf-lib)
function wrapText(font, text, size, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const ch of para) { if (font.widthOfTextAtSize(line + ch, size) > maxW) { out.push(line); line = ch.trim() ? ch : ''; } else line += ch; }
    out.push(line);
  }
  return out;
}

// 전자날인 사용 동의서 PDF
async function consentPdf(seal) {
  const K = await pdfKit(); const { PDFDocument, rgb, fontkit } = K.lib;
  const pdf = await PDFDocument.create(); pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(K.font, { subset: false });
  const png = await pdf.embedPng(await getBytes(seal.image_path));
  const pg = pdf.addPage([595.28, 841.89]); const L = 64, R = 595.28 - 64, black = rgb(0, 0, 0);
  let y = 770;
  const t = (s, size = 11, x = L, opt = {}) => pg.drawText(s, { x, y, size, font, color: black, ...opt });
  const title = '전자날인 사용 동의서';
  pg.drawText(title, { x: (595.28 - font.widthOfTextAtSize(title, 20)) / 2, y, size: 20, font, color: black }); y -= 50;
  const ag = agencies.find((a) => a.code === me.agency_code) || {};
  const rows = [['대리점명', ag.name || ''], ['대리점 코드', me.agency_code], ['대표자', me.contact_name || ''], ['등록 이미지 종류', seal.kind], ['등록일', fmt(seal.registered_at).slice(0, 10)]];
  rows.forEach(([k, v]) => { pg.drawRectangle({ x: L, y: y - 8, width: R - L, height: 26, borderColor: black, borderWidth: 0.6 });
    pg.drawLine({ start: { x: L + 120, y: y - 8 }, end: { x: L + 120, y: y + 18 }, thickness: 0.6, color: black }); t(k, 10.5, L + 10); t(v, 10.5, L + 132); y -= 26; });
  y -= 22;
  const body = `위 대리점(이하 "대리점")은 한국정보통신㈜(이하 "회사")와의 특약서·합의서 등 계약 문서를 회사가 운영하는 "KICC 파트너센터"에서 체결할 때, 아래 날인 이미지를 사용하는 것에 동의합니다.

1. 대리점 대표자가 파트너센터에 로그인하여 본인 확인 절차를 거친 뒤 "동의 및 날인"을 한 경우, 아래 이미지가 날인된 문서는 대리점이 실물 도장으로 날인한 것과 같은 효력이 있는 것으로 합니다.
2. 파트너센터는 날인 시각, 접속 정보, 본인 확인 방식, 문서 고유값(SHA-256)을 기록·보관하며, 이 기록은 체결 사실의 증빙으로 사용됩니다.
3. 대리점은 계정 정보가 타인에게 노출되지 않도록 관리하며, 날인 이미지의 변경·사용 중지가 필요하면 즉시 회사에 알립니다.
4. 보증(연대보증 포함)의 의사표시는 이 방식으로 하지 않으며, 관련 법령에 따라 서면으로 합니다.`;
  for (const line of wrapText(font, body, 10.5, R - L)) { t(line, 10.5); y -= 18; }
  y -= 10; t('[등록한 날인 이미지]', 10.5); y -= 12;
  const box = 110, sc = Math.min(box / png.width, box / png.height);
  pg.drawRectangle({ x: L, y: y - box - 10, width: box + 20, height: box + 20, borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 0.6 });
  pg.drawImage(png, { x: L + 10 + (box - png.width * sc) / 2, y: y - box + (box - png.height * sc) / 2, width: png.width * sc, height: png.height * sc });
  y -= box + 50;
  t('20      년      월      일', 12, (595.28 - font.widthOfTextAtSize('20      년      월      일', 12)) / 2); y -= 44;
  t(`대리점명 : ${ag.name || ''}`, 12, 300); y -= 28;
  t('대 표 자 :                               (인)', 12, 300); y -= 16;
  t('※ 법인은 법인인감, 개인사업자는 개인인감으로 날인', 9, 300, { color: rgb(0.35, 0.35, 0.35) }); y -= 34;
  t('첨부 : 인감증명서 1부 (법인은 법인인감증명서)', 10.5); y -= 18;
  t('한국정보통신㈜ 귀중', 14, R - font.widthOfTextAtSize('한국정보통신㈜ 귀중', 14));
  pg.drawText(`보내실 곳: ${MAIL_TO}`, { x: L, y: 40, size: 8, font, color: rgb(0.35, 0.35, 0.35), maxWidth: R - L });
  return pdf.save();
}

// ---------- 계약 상세 (본사·대리점 공통) ----------
async function ctDetailView(main) {
  const [{ data: c, error }, { data: evs }] = await Promise.all([
    sb.from('contracts').select('*').eq('id', st.ctId).maybeSingle(),
    sb.from('contract_events').select('*').eq('contract_id', st.ctId).order('at')]);
  if (error) throw error;
  if (!c) { st.ctId = null; return render(); }
  const hq = isAdmin(), canSign = !hq && c.status === 'sent';
  const { data: seal } = await sb.from('agency_seals').select('*').eq('agency_code', c.agency_code).maybeSingle();
  if (canSign && !(evs || []).some((e) => e.action === 'viewed' && e.actor === me.id)) sb.rpc('contract_viewed', { p_id: c.id }).then(() => {});
  const step = { draft: 0, rejected: 0, sent: 1, agency_signed: 2, completed: 3, cancelled: -1 }[c.status];
  main.innerHTML = `<div class="ct">
    <div class="crumbs"><a href="#" id="ctBack">전자계약</a> › <span>${ctNo(c.id)}</span></div>
    <div class="ct-detail">
      <div class="ct-side">
        <section class="card ct-info">
          <div class="ct-r1">${ctBadge(c.status)}<span class="muted">${esc(c.kind)} · 문서번호 ${ctNo(c.id)}</span></div>
          <h2>${esc(c.title)}</h2>
          <div class="muted">${esc(c.agency_code)} ${esc(agencyName(c.agency_code))}</div>
          ${c.memo ? `<div class="ct-memo">${esc(c.memo)}</div>` : ''}
          ${c.status === 'rejected' && c.reject_reason ? `<div class="ct-warn"><b>수정 요청</b><br>${esc(c.reject_reason)}</div>` : ''}
          ${step >= 0 ? `<ol class="ct-steps h">${['본사 작성', '대리점 날인', '본사 날인', '체결 완료'].map((l, i) => `<li class="${i < step || step === 3 ? 'done' : i === step ? 'now' : ''}">${l}</li>`).join('')}</ol>
            <p class="ct-stepnow muted">${(isAdmin() ? ['', '지금 단계: 대리점 대표자의 동의·날인을 기다리는 중', '지금 단계: 본사가 출력해 실물 날인 후 날인본을 올릴 차례', '']
              : ['', '지금 할 일: 계약서를 확인한 뒤 아래 [동의 및 날인]에서 날인해 주세요', '날인을 마쳤습니다. 본사가 출력해 날인하면 체결이 완료됩니다', ''])[step] || ''}</p>` : ''}
          ${c.marks?.length ? `<p class="ct-stepnow muted">대리점 날인: ${esc(ctMarkSummary(c.marks))}</p>` : ''}
          <div class="ct-files">
            <button class="btn small" data-dl="src">원본 PDF</button>
            ${c.signed_path ? '<button class="btn small" data-dl="signed">대리점 날인본</button>' : ''}
            ${c.final_path ? '<button class="btn small primary" data-dl="final">체결 완료본</button>' : ''}
            <button class="btn small" id="ctVerify">파일 진위 확인</button>
          </div>
        </section>
        <section class="card ct-act" id="ctAct"></section>
        <section class="card ct-log"><h4>진행 이력</h4><ul>${(evs || []).map((e) => `<li><b>${esc(CT_EV[e.action] || e.action)}</b>
          <span class="muted">${fmt(e.at)} · ${esc(e.actor_name || '')}${hq && e.ip ? ` · IP ${esc(e.ip)}` : ''}</span>${e.detail?.reason ? `<div class="muted">${esc(e.detail.reason)}</div>` : ''}</li>`).join('') || '<li class="muted">기록 없음</li>'}</ul>
          ${c.signed_at ? `<div class="ct-proof"><div>날인자: ${esc(c.signed_name || '')} · ${esc(c.sign_method || '')}</div><div>서버 기록 시각: ${fmt(c.signed_at)}${hq && c.sign_ip ? ` · IP ${esc(c.sign_ip)}` : ''}</div>
            <div>원본 SHA-256: <code>${esc(c.src_hash)}</code></div><div>날인본 SHA-256: <code>${esc(c.signed_hash || '')}</code></div></div>` : ''}</section>
      </div>
      <div class="ct-doc" id="ctDoc"><div class="empty">문서를 불러오는 중…</div></div>
    </div></div>`;
  main.querySelector('#ctBack').onclick = (e) => { e.preventDefault(); st.ctId = null; render(); };
  const fileOf = { src: [c.src_path, c.src_name || `${ctNo(c.id)}_원본.pdf`], signed: [c.signed_path, `${ctNo(c.id)}_${c.title}_대리점날인본.pdf`],
    final: [c.final_path, c.final_name || `${ctNo(c.id)}_${c.title}_체결완료본.pdf`] };
  main.querySelectorAll('[data-dl]').forEach((b) => b.onclick = async () => {
    const [p, n] = fileOf[b.dataset.dl]; try { saveBlob(new Blob([await getBytes(p)]), n.replace(/[\\/:*?"<>|]/g, '_')); } catch (e) { fail(e); }
  });
  main.querySelector('#ctVerify').onclick = () => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.pdf,application/pdf';
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return; const h = await sha256(await f.arrayBuffer());
      const hit = h === c.signed_hash ? '대리점 날인본' : h === c.src_hash ? '본사가 보낸 원본' : null;
      modal('파일 진위 확인', `<div class="${hit ? 'ct-ok' : 'ct-warn'}">${hit ? `✔ 이 파일은 파트너센터에 기록된 <b>${hit}</b>과 같습니다. 바뀐 곳이 없습니다.` : '파트너센터에 기록된 원본·날인본과 다릅니다. 내용이 바뀌었거나 다른 파일입니다.'}</div>
        <p class="hint">${esc(f.name)}<br>SHA-256: <code>${h}</code></p>`, async () => {}, '닫기');
    };
    inp.click();
  };
  const docBox = main.querySelector('#ctDoc');
  const showPath = c.signed_path || c.src_path;
  const sealUrl = !c.signed_path && canSign && seal?.status === 'approved' ? await signedUrl(seal.image_path) : null;
  ctRenderPages(docBox, await getBytes(showPath), c.signed_path ? [] : c.marks, { sealUrl }).catch(fail);
  const act = main.querySelector('#ctAct');
  if (hq) ctHqActions(act, c); else ctAgencyActions(act, c, seal, canSign);
  if (!act.innerHTML.trim()) act.remove();
}

function ctHqActions(act, c) {
  const btns = [];
  if (['draft', 'rejected', 'sent'].includes(c.status)) btns.push(`<button class="btn ${c.status === 'sent' ? '' : 'primary'}" id="hEdit">${c.status === 'sent' ? '회수해서 수정' : '수정 · 날인 요청'}</button>`);
  if (c.status === 'agency_signed') act.innerHTML = `<h4>본사 날인</h4><ol class="ct-howto"><li>대리점 날인본을 출력합니다. (마지막 쪽은 체결 확인서)</li><li>본사 날인란에 실물 도장을 찍고, 필요하면 간인합니다.</li><li>스캔한 PDF(또는 사진)를 올리면 체결이 완료됩니다.</li></ol>
    <div class="ct-btns"><button class="btn" data-dl2>출력용 날인본 받기</button><button class="btn primary" id="hFinal">본사 날인본 올리기</button></div>`;
  if (!['completed', 'cancelled'].includes(c.status)) btns.push('<button class="btn danger" id="hCancel">계약 취소</button>');
  if (btns.length) act.insertAdjacentHTML('beforeend', `<div class="ct-btns">${btns.join('')}</div>`);
  const q = (s) => act.querySelector(s);
  if (q('[data-dl2]')) q('[data-dl2]').onclick = () => document.querySelector('[data-dl="signed"]').click();
  if (q('#hEdit')) q('#hEdit').onclick = async () => {
    if (c.status === 'sent') {
      if (!confirm('대리점의 날인 요청을 회수하고 수정할까요?')) return;
      const { error } = await sb.from('contracts').update({ status: 'draft' }).eq('id', c.id); if (error) return fail(error);
      await sb.from('contract_events').insert({ contract_id: c.id, action: 'recalled' });
    }
    st.ctEdit = c.id; render();
  };
  if (q('#hCancel')) q('#hCancel').onclick = () => modal('계약 취소', '<label class="field"><span>사유</span><textarea name="reason" rows="3" required></textarea></label>', async (v) => {
    const { error } = await sb.from('contracts').update({ status: 'cancelled' }).eq('id', c.id); if (error) throw error;
    await sb.from('contract_events').insert({ contract_id: c.id, action: 'cancelled', detail: { reason: v.reason } }); toast('취소했습니다.'); render();
  }, '계약 취소');
  if (q('#hFinal')) q('#hFinal').onclick = () => modal('본사 날인본 올리기', `<p class="hint">본사 도장을 찍은 날인본을 스캔해 올려 주세요. 올리면 대리점도 체결 완료본을 내려받을 수 있습니다.</p>
    <label class="field"><span>파일 (PDF 또는 이미지)</span><input type="file" name="f" accept=".pdf,application/pdf,image/*" required></label>`, async (v, f) => {
    const file = f.querySelector('[name=f]').files[0]; if (!file) throw new Error('파일을 선택하세요.');
    const ext = (file.name.match(/\.[A-Za-z0-9]{1,5}$/) || ['.pdf'])[0].toLowerCase();
    const path = `${c.agency_code}/contracts/${crypto.randomUUID()}_final${ext}`;
    const { error: ue } = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream' }); if (ue) throw ue;
    const { error } = await sb.from('contracts').update({ status: 'completed', final_path: path, final_name: `${ctNo(c.id)}_${c.title}_체결완료본${ext}`,
      final_at: new Date().toISOString(), final_by: myName() }).eq('id', c.id);
    if (error) throw error;
    await sb.from('contract_events').insert({ contract_id: c.id, action: 'completed', detail: { file: file.name } });
    toast('체결이 완료됐습니다.'); render();
  }, '올리기');
}

function ctAgencyActions(act, c, seal, canSign) {
  if (!canSign) {
    if (c.status === 'agency_signed') act.innerHTML = '<p>날인을 마쳤습니다. 본사가 날인하면 <b>체결 완료본</b>을 내려받을 수 있습니다.</p>';
    if (c.status === 'completed') act.innerHTML = '<p>체결이 완료됐습니다. 위의 <b>체결 완료본</b>을 보관해 주세요.</p>';
    if (c.status === 'rejected') act.innerHTML = '<p>수정 요청을 보냈습니다. 본사가 수정해서 다시 보내면 날인할 수 있습니다.</p>';
    return;
  }
  if (seal?.status !== 'approved') {
    act.innerHTML = `<h4>날인 전 준비</h4><p>본사 승인을 받은 날인 이미지가 있어야 날인할 수 있습니다. ${seal ? '동의서 원본을 우편으로 보내셨다면 본사 승인을 기다려 주세요.' : '전자계약 첫 화면에서 도장 이미지를 등록해 주세요.'}</p>
      <div class="ct-btns"><button class="btn" id="aReject">수정 요청</button></div>`;
  } else {
    act.innerHTML = `<h4>동의 및 날인</h4>
      <p class="hint">문서에 표시된 자리에 등록한 날인 이미지가 찍힙니다. 끝까지 읽고 진행해 주세요.</p>
      <form id="signF">
        <label class="ct-agree"><input type="checkbox" name="agree" required> 계약서 내용을 모두 확인했으며, 등록한 날인 이미지로 날인하는 데 동의합니다.</label>
        <label class="field"><span>본인 확인 (파트너센터 비밀번호)</span><input type="password" name="pw" required autocomplete="current-password"></label>
        <div class="ct-btns"><button type="button" class="btn" id="aReject">수정 요청</button><button class="btn primary">동의 및 날인</button></div>
      </form>`;
    act.querySelector('#signF').onsubmit = async (e) => {
      e.preventDefault(); const b = e.target.querySelector('.btn.primary'); b.disabled = true; b.textContent = '날인하는 중…';
      try { await ctSign(c, seal, e.target.pw.value); toast('날인했습니다. 본사 날인 후 체결이 완료됩니다.'); render(); }
      catch (err) { fail(err); b.disabled = false; b.textContent = '동의 및 날인'; }
    };
  }
  act.querySelector('#aReject').onclick = () => modal('수정 요청', '<label class="field"><span>수정이 필요한 내용</span><textarea name="reason" rows="4" required></textarea></label>', async (v) => {
    const { error } = await sb.rpc('contract_reject', { p_id: c.id, p_reason: v.reason }); if (error) throw error; toast('본사에 수정 요청을 보냈습니다.'); render();
  }, '보내기');
}

// 날인본 만들기: 원본 확인 → 날인 이미지 → 각 쪽 하단 문서번호 → 체결 확인서 → 업로드 → 서버 기록
async function ctSign(c, seal, pw) {
  const { error: ae } = await sb.auth.signInWithPassword({ email: me.email, password: pw });
  if (ae) throw new Error('비밀번호가 맞지 않습니다.');
  const src = await getBytes(c.src_path);
  const srcHash = await sha256(src);
  if (srcHash !== c.src_hash) throw new Error('원본 문서가 본사가 보낸 것과 다릅니다. 본사에 문의해 주세요.');
  const K = await pdfKit(); const { PDFDocument, rgb, fontkit } = K.lib;
  const pdf = await PDFDocument.load(src); pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(K.font, { subset: false });
  const png = await pdf.embedPng(await getBytes(seal.image_path));
  const pages = pdf.getPages(), now = new Date(), gray = rgb(0.45, 0.45, 0.45);
  c.marks.forEach((m) => {
    const pg = pages[m.p - 1]; if (!pg) return;
    const sc = Math.min(m.w / png.width, m.w / png.height), w = png.width * sc, h = png.height * sc;
    pg.drawImage(png, { x: m.x - w / 2, y: m.y - h / 2, width: w, height: h });
  });
  const foot = `KICC 파트너센터 전자계약 ${ctNo(c.id)} · 원본 ${srcHash.slice(0, 16)} · ${pages.length + 1}쪽 중`;
  pages.forEach((pg, i) => pg.drawText(`${foot} ${i + 1}쪽`, { x: 24, y: 12, size: 6.5, font, color: gray }));
  // 체결 확인서
  const ag = agencies.find((a) => a.code === c.agency_code) || {};
  const pg = pdf.addPage([595.28, 841.89]); const L = 60, R = 535; let y = 770;
  const T = (s, size = 10.5, x = L, color = rgb(0, 0, 0)) => pg.drawText(s, { x, y, size, font, color });
  const ti = '전자 체결 확인서'; pg.drawText(ti, { x: (595.28 - font.widthOfTextAtSize(ti, 19)) / 2, y, size: 19, font }); y -= 26;
  T('이 문서는 KICC 파트너센터에서 아래와 같이 대리점이 동의·날인했음을 확인합니다.', 9.5, L, gray); y -= 30;
  const ua = navigator.userAgent;
  const env = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'macOS' : '기타';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : '브라우저';
  const rows = [['문서 번호', ctNo(c.id)], ['계약명', `${c.title} (${c.kind})`], ['대리점', `${c.agency_code} ${ag.name || ''}`],
    ['날인자', `${myName()} (대표자 · ${me.email})`], ['본인 확인', '파트너센터 로그인 + 비밀번호 재확인'],
    ['날인 이미지', `${seal.kind} · 본사 승인 ${fmt(seal.approved_at).slice(0, 10)} (전자날인 사용 동의서 수령)`],
    ['동의 시각', `${fmt(now)} (이용 기기 기준, 서버 기록 시각은 파트너센터에 보관)`], ['접속 환경', `${env} · ${br}`],
    ['원본 SHA-256', srcHash], ['날인 위치', ctMarkSummary(c.marks)]];
  rows.forEach(([k, v]) => {
    const lines = wrapText(font, v, 9.5, R - L - 130), hh = Math.max(26, lines.length * 14 + 12);
    pg.drawRectangle({ x: L, y: y - hh + 18, width: R - L, height: hh, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
    pg.drawRectangle({ x: L, y: y - hh + 18, width: 118, height: hh, color: rgb(0.95, 0.95, 0.95), borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
    T(k, 9.5, L + 10); lines.forEach((ln, i) => pg.drawText(ln, { x: L + 130, y: y - i * 14, size: 9.5, font }));
    y -= hh;
  });
  y -= 24;
  for (const ln of wrapText(font, `위 대리점은 본 문서(${pages.length}쪽)의 내용을 확인하고, 사전에 서면으로 동의한 날인 이미지로 날인하는 데 동의하였습니다. 한국정보통신㈜은 이 날인본을 출력하여 실물 날인함으로써 계약을 체결합니다.\n\n날인본의 진위는 파트너센터의 [파일 진위 확인] 기능으로 확인할 수 있으며, 파일이 한 글자라도 바뀌면 확인되지 않습니다.`, 10, R - L)) { T(ln, 10); y -= 17; }
  pg.drawText(`${foot} ${pages.length + 1}쪽`, { x: 24, y: 12, size: 6.5, font, color: gray });
  const out = await pdf.save();
  const signedHash = await sha256(out);
  const path = `${c.agency_code}/contracts/${crypto.randomUUID()}_signed.pdf`;
  const { error: ue } = await sb.storage.from(BUCKET).upload(path, new Blob([out], { type: 'application/pdf' }), { contentType: 'application/pdf' });
  if (ue) throw ue;
  const { error } = await sb.rpc('contract_sign', { p_id: c.id, p_src_hash: srcHash, p_signed_path: path, p_signed_hash: signedHash,
    p_method: '파트너센터 로그인 + 비밀번호 재확인', p_ua: ua });
  if (error) throw error;
}

// ---------- 대리점 검색 선택: 코드나 대리점명 일부를 입력해 빠르게 찾기 ----------
// <select class="ag-search">는 검색 입력칸으로 바뀌고(원래 select는 숨겨진 채 값만 보관), .agency-pick 체크 목록에는 검색칸이 붙습니다.
const agNorm = (s) => String(s || '').toLowerCase().replace(/㈜|\(주\)|주식회사|[\s·()]/g, '');
const agMatch = (code, text, q) => !q || agNorm(code).startsWith(q) || agNorm(String(text).split(' · ').slice(1).join(' · ') || text).includes(q);
function agSearchify(sel) {
  if (sel.dataset.enh) return; sel.dataset.enh = '1';
  const box = document.createElement('div'); box.className = 'agc-combo';
  const inp = document.createElement('input'); Object.assign(inp, { type: 'text', autocomplete: 'off', placeholder: '코드 또는 대리점명 입력' });
  const list = document.createElement('div'); list.className = 'agc-list'; list.hidden = true;
  sel.parentNode.insertBefore(box, sel); box.append(inp, list, sel);
  sel.hidden = true; sel.tabIndex = -1; if (sel.required) { sel.required = false; inp.required = true; }
  const label = () => (sel.value ? sel.selectedOptions[0]?.textContent || '' : '');
  let hits = [], cur = 0, prev = sel.value;
  inp.value = label();
  const draw = (q) => {
    hits = [...sel.options].filter((o) => o.value && agMatch(o.value, o.textContent, q));
    if (q) hits.sort((a, b) => (agNorm(b.value) === q) - (agNorm(a.value) === q));
    cur = Math.max(0, Math.min(cur, hits.length - 1));
    list.innerHTML = hits.length ? hits.map((o, i) => `<div class="agc-item${i === cur ? ' on' : ''}${o.value === sel.value ? ' sel' : ''}" data-i="${i}">${esc(o.textContent)}</div>`).join('')
      : '<div class="agc-none">일치하는 대리점이 없습니다</div>';
    list.hidden = false;
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (o) => {
    if (!o) return;
    sel.value = o.value; inp.value = o.textContent; list.hidden = true; inp.blur();
    if (sel.value !== prev) { prev = sel.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
  };
  inp.onfocus = () => { inp.select(); cur = Math.max(0, [...sel.options].filter((o) => o.value).findIndex((o) => o.value === sel.value)); draw(''); };
  liveSearch(inp, (e) => { e.stopPropagation?.(); cur = 0; draw(agNorm(inp.value)); });
  inp.onchange = (e) => e.stopPropagation(); // 검색칸 자체 변경은 바깥 화면에 알리지 않음(값은 select로만)
  inp.onblur = () => setTimeout(() => { list.hidden = true; inp.value = label(); }, 120);
  inp.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) return draw(agNorm(inp.value));
      cur = (cur + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(hits.length, 1);
      list.querySelectorAll('.agc-item').forEach((el, i) => el.classList.toggle('on', i === cur)); list.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter') { e.preventDefault(); if (!list.hidden) pick(hits[cur]); }
    else if (e.key === 'Escape') { list.hidden = true; inp.value = label(); inp.blur(); }
  };
  list.onmousedown = (e) => e.preventDefault(); // 입력칸 포커스 유지
  list.onclick = (e) => { e.preventDefault(); // <label> 안에 있을 때 클릭이 입력칸으로 다시 가지 않게
    const it = e.target.closest('.agc-item'); if (it) pick(hits[+it.dataset.i]); };
}
function agFilterify(pickBox) {
  if (pickBox.dataset.enh) return; pickBox.dataset.enh = '1';
  const inp = document.createElement('input'); Object.assign(inp, { type: 'text', autocomplete: 'off', className: 'agc-filter', placeholder: '코드 또는 대리점명으로 찾기 (전체 선택·해제는 보이는 대리점에만 적용)' });
  pickBox.parentNode.insertBefore(inp, pickBox);
  liveSearch(inp, () => { const q = agNorm(inp.value);
    pickBox.querySelectorAll('label').forEach((l) => { const c = l.querySelector('input'); l.hidden = !agMatch(c?.value, l.textContent, q); }); });
  inp.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
}
const agEnhance = () => {
  document.querySelectorAll('select.ag-search:not([data-enh])').forEach(agSearchify);
  document.querySelectorAll('.agency-pick:not([data-enh])').forEach(agFilterify);
};
new MutationObserver(agEnhance).observe(document.body, { childList: true, subtree: true });
agEnhance();

// =====================================================================
//  장비 주문 (v40) — 이지몰 점검 기간에 대리점이 파트너센터에서 장비 주문
//  대리점: ① 상품·수량 → ② 배송지(주소 검색) → ③ 결제·증빙 → 제출 / 내 주문 내역
//  금액은 DB가 상품 가격으로 다시 계산 (화면 계산은 미리보기용)
// =====================================================================
const ORDER_MAIL_TO = 'separk@kicc.co.kr';   // 출고요청 받는 담당자 (12/10 사용자 지정)
const ORD_ST = { submitted: ['접수', 'wait'], paid: ['입금 확인', 'ok'], shipped: ['출고 완료', 'done'], canceled: ['취소', 'no'] };
const ordChip = (s) => `<span class="ord-chip ${ORD_ST[s]?.[1] || ''}">${ORD_ST[s]?.[0] || esc(s)}</span>`;
// 본사가 담당자에게 메일(출고요청)을 보냈는지 — 사용자 기준 가장 중요한 상태 (12/10)
const ordMailChip = (o) => o.status === 'canceled' ? ordChip('canceled') : o.mailed_at ? `<span class="ord-chip ok">메일 보냄 ${fmt(o.mailed_at).slice(5, 16)}</span>` : '<span class="ord-chip wait">메일 전</span>';
const ordAgChip = (o) => o.status === 'submitted' && o.mailed_at ? '<span class="ord-chip ok">출고 요청됨</span>' : ordChip(o.status);
const ordLine = (p, q) => { const amt = p.price * q; return p.vat_included ? { amt, sup: Math.round(amt / 1.1), vat: amt - Math.round(amt / 1.1) } : { amt: amt + Math.round(amt * 0.1), sup: amt, vat: Math.round(amt * 0.1) }; };
const ordSum = (prods, cart) => { let sup = 0, vat = 0, n = 0, kinds = 0; for (const p of prods) { const q = cart[p.id] || 0; if (!q) continue; const l = ordLine(p, q); sup += l.sup; vat += l.vat; n += q; kinds++; } return { sup, vat, total: sup + vat, n, kinds }; };
const ordPeriod = (S) => S?.open_from ? `${fmt(S.open_from).slice(0, 16)} ~ ${S.open_to ? fmt(S.open_to).slice(0, 16) : '종료 시 안내'}` : '미정';
const ordCartKey = () => `portal_order_cart_${me.id}`;
const ordLoadCart = () => { try { return JSON.parse(sessionStorage.getItem(ordCartKey()) || '{}'); } catch { return {}; } };
const ordSaveCart = (c) => { try { sessionStorage.setItem(ordCartKey(), JSON.stringify(c)); } catch {} };
const phoneF = (v) => { const d = String(v || '').replace(/\D/g, '').slice(0, 11); return d.length > 7 ? `${d.slice(0, 3)}-${d.slice(3, d.length - 4)}-${d.slice(-4)}` : d.length > 3 ? `${d.slice(0, 3)}-${d.slice(3)}` : d; };

// 주소 검색: 카카오(다음) 우편번호 서비스 — 키 없이 쓰는 공개 서비스
let postcodeJs = null;
const loadPostcode = () => postcodeJs ||= new Promise((ok, no) => {
  if (window.daum?.Postcode) return ok();
  const s = document.createElement('script'); s.src = 'https://t1.kakaocdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
  s.onload = () => ok(); s.onerror = () => { postcodeJs = null; no(new Error('주소 검색을 불러오지 못했습니다. 직접 입력해 주세요.')); };
  document.head.appendChild(s);
});
async function addrSearch(onPick) {
  try { await loadPostcode(); } catch (e) { return fail(e); }
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = '<div class="modal card addr-modal"><div class="addr-h"><h3>주소 검색</h3><button type="button" class="btn small" data-x>닫기</button></div><div class="addr-box"></div></div>';
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.querySelector('[data-x]').onclick = close; bg.onclick = (e) => { if (e.target === bg) close(); };
  new window.daum.Postcode({
    width: '100%', height: '100%',
    oncomplete: (d) => {
      const extra = d.userSelectedType === 'R' && d.buildingName && d.apartment === 'Y' ? ` (${d.buildingName})` : d.userSelectedType === 'R' && d.bname ? ` (${d.bname})` : '';
      onPick({ zip: d.zonecode, addr1: (d.userSelectedType === 'R' ? d.roadAddress : d.jibunAddress) + extra }); close();
    },
  }).embed(bg.querySelector('.addr-box'));
}

async function viewOrder(main) {
  const [S, P, O] = await Promise.all([
    sb.from('order_settings').select('*').eq('id', 1).maybeSingle(),
    sb.from('order_products').select('*').eq('active', true).order('sort').order('id'),
    sb.from('orders').select('*').eq('agency_code', me.agency_code).order('created_at', { ascending: false }).limit(100),
  ]);
  if (S.error) throw S.error;
  const set = S.data || {}, prods = P.data || [], orders = O.data || [];
  const open = set.open_from && new Date(set.open_from) <= new Date() && (!set.open_to || new Date(set.open_to) >= new Date());
  const view = st.oView || (open ? 'new' : 'list');
  const step = st.oStep || 1;
  const cart = st.oCart || (st.oCart = ordLoadCart());
  for (const k of Object.keys(cart)) if (!prods.some((p) => String(p.id) === k)) delete cart[k];
  const sum = ordSum(prods, cart);
  const head = `<div class="iss-head"><div><h2>${esc(set.title || '장비 주문')}</h2><p>주문 기간: <b>${esc(ordPeriod(set))}</b>${open ? '' : ' · <span class="hl">지금은 주문 기간이 아닙니다</span>'}</p></div></div>
    <div class="seg ord-seg"><button type="button" class="${view === 'new' ? 'on' : ''}" data-ov="new" ${open ? '' : 'disabled'}>주문하기</button><button type="button" class="${view === 'list' ? 'on' : ''}" data-ov="list">내 주문 내역 ${orders.length ? `<b>${orders.length}</b>` : ''}</button></div>`;
  const bindHead = () => main.querySelectorAll('[data-ov]').forEach((b) => b.onclick = () => { st.oView = b.dataset.ov; st.oStep = 1; render(); });

  if (view === 'list') {
    main.innerHTML = head + (orders.length ? `<div class="ord-list">${orders.map((o) => `<section class="card ord-card">
      <div class="ord-ch"><div><b>주문 #${o.id}</b> <span class="muted small">${fmt(o.created_at).slice(0, 16)} · ${esc(o.orderer)}</span></div>${ordAgChip(o)}</div>
      <div class="ord-items">${(o.items || []).map((i) => `<div><span>${esc(i.name)}${i.spec ? ` <small class="muted">${esc(i.spec)}</small>` : ''}</span><span>${nW(i.qty)}개</span><b>${nW(i.amount)}</b></div>`).join('')}</div>
      <div class="ord-tot">합계 <b>${nW(o.total)}원</b> <small class="muted">(공급가 ${nW(o.supply)} + 부가세 ${nW(o.vat)})</small></div>
      <div class="ord-meta"><span>이지몰 ID <b>${esc(o.mall_id || '-')}</b></span><span>받는 분 ${esc(o.ship_name)} · ${esc(o.ship_phone)}</span><span>${esc(o.zip ? `[${o.zip}] ` : '')}${esc(o.addr1)} ${esc(o.addr2)}</span>
        <span>${o.pay_method === 'post' ? '<b>후결제</b>' : o.pay_method === 'card' ? '선결제 · 신용카드' : `선결제 · 계좌이체${o.payer_name ? ` · 입금자 ${esc(o.payer_name)}` : ''}${o.pay_amount ? ` · ${nW(o.pay_amount)}원` : ''}`}${o.proof_path ? ` · <button type="button" class="linkish" data-pv="${esc(o.proof_path)}" data-name="${esc(o.proof_name || '증빙')}">증빙 보기</button>` : ''}</span>
        ${o.invoice_no ? `<span class="ord-inv">${esc(o.courier || '택배')} 송장번호 <b>${esc(o.invoice_no)}</b></span>` : ''}</div>
      ${o.status === 'submitted' ? `<div class="ord-act"><button type="button" class="btn small danger" data-ocancel="${o.id}">주문 취소</button></div>` : ''}
    </section>`).join('')}</div>` : '<div class="card empty">아직 주문이 없습니다.</div>');
    bindHead(); bindDownloads(main);
    main.querySelectorAll('[data-ocancel]').forEach((b) => b.onclick = async () => {
      if (!confirm(`주문 #${b.dataset.ocancel}을(를) 취소할까요?`)) return;
      const { error } = await sb.from('orders').update({ status: 'canceled' }).eq('id', b.dataset.ocancel); if (error) return fail(error);
      bustBadges(); toast('주문을 취소했습니다.'); render();
    });
    return;
  }

  const steps = `<ol class="ord-steps">${['상품 선택', '배송지', '결제·증빙'].map((l, i) => `<li class="${step === i + 1 ? 'on' : step > i + 1 ? 'done' : ''}"><i>${i + 1}</i>${l}</li>`).join('')}</ol>`;
  const bar = (left, right) => `<div class="ord-bar"><div class="ord-sum"><span>${sum.kinds}종 ${nW(sum.n)}개</span><b>${nW(sum.total)}원</b><small>부가세 포함</small></div><div class="ord-btns">${left}${right}</div></div>`;

  if (step === 1) {
    // 색상·옵션만 다른 상품은 한 칸으로 묶고, 옵션은 체크해서 고름 (12/10 사용자 요청)
    const CLR = { BL: '블랙', B: '블랙', WH: '화이트', W: '화이트' }, CRE = /\((BL|WH|B|W)\)/g;
    // 메모리(4GB/8GB)만 다른 것도 한 칸으로 — 옵션에 추가 금액 표시 (12/10 사용자 요청)
    const MRE = /_(4|8)GB?(?=$|[_+])|\((4|8)G\)/g, memOf = (n) => { const m = /_(4|8)GB?(?=$|[_+])|\((4|8)G\)/.exec(n); return m ? (m[1] || m[2]) + 'GB' : ''; };
    const base = (n) => n.replace(CRE, '').replace(MRE, '').replace(/\s{2,}/g, ' ');
    const groups = [];
    for (const p of prods) {
      const key = (p.category || '기타') + '|' + base(p.name);
      let g = groups.find((x) => x.key === key);
      if (!g) groups.push(g = { key, cat: p.category || '기타', title: base(p.name), items: [] });
      g.items.push(p);
    }
    const optLabel = (p, g) => {
      if (g.items.every((x) => x.name === p.name)) return p.spec || '기본';
      const mems = new Set(g.items.map((x) => memOf(x.name))), mem = mems.size > 1 ? memOf(p.name) : '';
      const noMem = (n) => n.replace(MRE, ''), sameClr = g.items.every((x) => noMem(x.name) === noMem(p.name));
      if (sameClr) return [mem, p.spec].filter(Boolean).join(' · ') || '기본';
      const nm = noMem(p.name).replace(/^\(N\)/, ''), segs = [];
      for (const m of nm.matchAll(/\((BL|WH|B|W)\)/g)) {
        const ws = nm.slice(0, m.index).split(/[\s_+\]]+/).filter(Boolean);
        let w = ws.pop() || ''; if (w.length <= 2 && ws.length) w = ws.pop() + ' ' + w;
        segs.push(`${w} ${CLR[m[1]]}`);
      }
      const lab = segs.join(' + '), dup = { Black: '블랙', White: '화이트' }[p.spec];
      return [mem, lab, p.spec && !(dup && segs.length === 1 && lab.endsWith(dup)) ? p.spec : ''].filter(Boolean).join(' · ');
    };
    const won = (v) => (Number(v) ? `${nW(v)}원` : '무상');
    const price = (g) => { const ps = [...new Set(g.items.map((x) => x.price))]; return ps.length === 1 ? won(ps[0]) : `${won(Math.min(...ps))}~`; };
    const vatTxt = (p) => (!Number(p.price) ? '0원' : p.vat_included ? '부가세 포함' : '부가세 별도');
    const qtyBox = (p) => `<div class="qty"><button type="button" data-q="-1" aria-label="빼기">−</button><input type="number" inputmode="numeric" min="0" max="${p.max_qty}" value="${cart[p.id] || 0}" aria-label="${esc(p.name)} 수량"><button type="button" data-q="1" aria-label="더하기">+</button></div>`;
    const one = (g) => { const p = g.items[0]; return `<div class="ord-p ${cart[p.id] ? 'sel' : ''}" data-p="${p.id}">
        <div class="ord-pn"><b>${esc(p.name)}</b>${p.spec ? `<small>${esc(p.spec)}</small>` : ''}</div>
        <div class="ord-pp"><b>${won(p.price)}</b><small>${vatTxt(p)}</small></div>${qtyBox(p)}</div>`; };
    const multi = (g) => { const diff = new Set(g.items.map((x) => x.price)).size > 1, lo = Math.min(...g.items.map((x) => x.price));
      g.items.sort((a, b) => memOf(a.name).localeCompare(memOf(b.name)) || (a.sort - b.sort)); return `<div class="ord-p ord-g ${g.items.some((x) => cart[x.id]) ? 'sel' : ''}">
        <div class="ord-gh"><div class="ord-pn"><b>${esc(g.title)}</b><small>색상·옵션 ${g.items.length}가지 — 체크해서 고르세요</small></div>
          <div class="ord-pp"><b>${price(g)}</b><small>${vatTxt(g.items[0])}</small></div></div>
        <div class="ord-opts">${g.items.map((p) => `<div class="ord-o ${cart[p.id] ? 'on' : ''}" data-o="${p.id}">
          <label class="ord-ck"><input type="checkbox" ${cart[p.id] ? 'checked' : ''}><span>${esc(optLabel(p, g))}${diff && p.price > lo ? ` <em>+${nW(p.price - lo)}원</em>` : ''}</span></label>${qtyBox(p)}</div>`).join('')}</div></div>`; };
    const cats = [...new Set(groups.map((g) => g.cat))];
    main.innerHTML = head + steps + (prods.length > 8 ? `<div class="card ord-find"><input type="search" id="oFind" placeholder="모델명 검색 (예: TS-137, EK-192, 금전통)" aria-label="상품 검색"></div>` : '') + (prods.length ? cats.map((c) => `<section class="card ord-cat">${cats.length > 1 ? `<h3>${esc(c)}</h3>` : ''}
      ${groups.filter((g) => g.cat === c).map((g) => g.items.length > 1 ? multi(g) : one(g)).join('')}</section>`).join('') : '<div class="card empty">등록된 상품이 없습니다. 본사 담당자에게 문의해 주세요.</div>')
      + bar('', `<button type="button" class="btn primary" id="oNext" ${sum.n ? '' : 'disabled'}>다음: 배송지</button>`);
    bindHead();
    const upd = () => { ordSaveCart(cart); const s2 = ordSum(prods, cart); const b = main.querySelector('.ord-sum'); b.innerHTML = `<span>${s2.kinds}종 ${nW(s2.n)}개</span><b>${nW(s2.total)}원</b><small>부가세 포함</small>`; main.querySelector('#oNext').disabled = !s2.n; };
    const bindQty = (row, id, card) => {
      const p = prods.find((x) => String(x.id) === id), inp = row.querySelector('.qty input'), ck = row.querySelector('.ord-ck input');
      const setQ = (q) => {
        q = Math.max(0, Math.min(p.max_qty, Math.floor(Number(q) || 0)));
        if (q) cart[id] = q; else delete cart[id];
        inp.value = q; row.classList.toggle('on', q > 0); row.classList.toggle('sel', q > 0); if (ck) ck.checked = q > 0;
        if (card) card.classList.toggle('sel', [...card.querySelectorAll('.ord-o')].some((o) => cart[o.dataset.o]));
        upd();
      };
      row.querySelectorAll('[data-q]').forEach((b) => b.onclick = () => setQ((cart[id] || 0) + Number(b.dataset.q)));
      inp.onchange = () => setQ(inp.value); inp.onfocus = () => inp.select();
      if (ck) ck.onchange = () => setQ(ck.checked ? Math.max(1, cart[id] || 0) : 0);
    };
    main.querySelectorAll('.ord-p[data-p]').forEach((row) => bindQty(row, row.dataset.p));
    main.querySelectorAll('.ord-g').forEach((card) => card.querySelectorAll('.ord-o').forEach((o) => bindQty(o, o.dataset.o, card)));
    const find = main.querySelector('#oFind');
    if (find) liveSearch(find, () => {
      const k = find.value.trim().toUpperCase().replace(/\s+/g, '');
      main.querySelectorAll('.ord-cat').forEach((sec) => {
        let any = false;
        sec.querySelectorAll('.ord-p').forEach((row) => { const t = row.querySelector('.ord-pn').textContent.toUpperCase().replace(/\s+/g, ''); const on = !k || t.includes(k) || row.classList.contains('sel'); row.hidden = !on; any ||= on; });
        sec.hidden = !any;
      });
    });
    main.querySelector('#oNext').onclick = () => { st.oStep = 2; render(); };
    return;
  }

  if (!sum.n) { st.oStep = 1; return render(); }
  const last = orders.find((o) => o.addr1) || {};
  // 처음엔 빈칸(바로 입력) — 지난 배송지는 버튼으로만 불러옴 (12/10 사용자 요청)
  const ship = st.oShip || (st.oShip = { mall_id: last.mall_id || '', ship_name: '', ship_phone: '', ship_phone2: '', zip: '', addr1: '', addr2: '', ship_memo: '' });

  if (step === 2) {
    main.innerHTML = head + steps + `<form class="card ord-form" id="oShip" autocomplete="on">
      <div class="ord-shiphead"><h3>배송지</h3>${last.addr1 ? '<button type="button" class="btn sm" id="oLast">지난 배송지 불러오기</button>' : ''}</div>
      <label class="field"><span><em class="rq req">필수</em>이지몰 로그인 아이디</span><input name="mall_id" required maxlength="40" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="이지몰에 로그인하는 아이디" value="${esc(ship.mall_id)}"><small class="muted">아이디가 없으면 출고가 안 됩니다.</small></label>
      <div class="row2"><label class="field"><span><em class="rq req">필수</em>받는 분</span><input name="ship_name" required maxlength="30" placeholder="받는 분 이름 또는 상호" value="${esc(ship.ship_name)}" autocomplete="name"></label>
        <label class="field"><span><em class="rq req">필수</em>연락처</span><input name="ship_phone" required inputmode="tel" maxlength="13" placeholder="010-0000-0000" value="${esc(ship.ship_phone)}" autocomplete="tel"></label></div>
      <label class="field"><span><em class="rq opt">선택</em>추가 연락처</span><input name="ship_phone2" inputmode="tel" maxlength="13" value="${esc(ship.ship_phone2)}"></label>
      <div class="field"><span><em class="rq req">필수</em>주소</span>
        <div class="addr-row"><input name="zip" required readonly placeholder="우편번호" value="${esc(ship.zip)}"><button type="button" class="btn" id="oAddr">주소 검색</button></div>
        <input name="addr1" required readonly placeholder="주소 검색을 눌러 주세요" value="${esc(ship.addr1)}">
        <input name="addr2" maxlength="80" placeholder="상세 주소 (동·호수, 층 등)" value="${esc(ship.addr2)}" autocomplete="address-line2"></div>
      <label class="field"><span><em class="rq opt">선택</em>배송 메모</span><input name="ship_memo" maxlength="100" placeholder="예: 부재 시 경비실" value="${esc(ship.ship_memo)}"></label>
      ${set.ship_notice ? `<div class="ord-note">${md(set.ship_notice)}</div>` : ''}
    </form>` + bar('<button type="button" class="btn" id="oPrev">이전</button>', '<button type="button" class="btn primary" id="oNext">다음: 결제·증빙</button>');
    bindHead();
    const f = main.querySelector('#oShip');
    const keep = () => Object.assign(ship, form(f));
    f.querySelectorAll('[name=ship_phone],[name=ship_phone2]').forEach((i) => i.oninput = () => { i.value = phoneF(i.value); });
    const pick = () => addrSearch(({ zip, addr1 }) => { f.zip.value = zip; f.addr1.value = addr1; f.addr2.focus(); keep(); });
    main.querySelector('#oAddr').onclick = pick; f.addr1.onclick = pick; f.zip.onclick = pick;
    const lb = main.querySelector('#oLast');
    if (lb) lb.onclick = () => { for (const k of ['ship_name', 'ship_phone', 'ship_phone2', 'zip', 'addr1', 'addr2']) f[k].value = last[k] || ''; keep(); };
    main.querySelector('#oPrev').onclick = () => { keep(); st.oStep = 1; render(); };
    main.querySelector('#oNext').onclick = () => {
      keep();
      if (!String(ship.mall_id || '').trim()) { f.mall_id.focus(); return toast('이지몰 로그인 아이디를 입력해 주세요.', true); }
      if (!ship.ship_name.trim()) return toast('받는 분을 입력해 주세요.', true);
      if (String(ship.ship_phone).replace(/\D/g, '').length < 9) return toast('연락처를 확인해 주세요.', true);
      if (!ship.addr1) return toast('주소 검색으로 주소를 넣어 주세요.', true);
      if (!ship.addr2.trim() && !confirm('상세 주소가 비어 있습니다. 이대로 진행할까요?')) return;
      st.oStep = 3; render();
    };
    return;
  }

  // ③ 결제·증빙
  const pay = st.oPay || (st.oPay = { kind: 'pre', pay_method: 'bank', payer_name: '', pay_amount: '', pay_date: todayStr() });
  const lines = prods.filter((p) => cart[p.id]).map((p) => ({ p, q: cart[p.id], ...ordLine(p, cart[p.id]) }));
  main.innerHTML = head + steps + `<div class="ord-pay">
    <section class="card ord-review"><h3>주문 확인</h3>
      <table class="tbl ord-tbl"><thead><tr><th>상품</th><th class="num">수량</th><th class="num">금액</th></tr></thead><tbody>
      ${lines.map((l) => `<tr><td>${esc(l.p.name)}${l.p.spec ? `<small class="muted"> ${esc(l.p.spec)}</small>` : ''}</td><td class="num">${nW(l.q)}</td><td class="num">${nW(l.amt)}</td></tr>`).join('')}
      </tbody><tfoot><tr><td>공급가액</td><td></td><td class="num">${nW(sum.sup)}</td></tr><tr><td>부가세</td><td></td><td class="num">${nW(sum.vat)}</td></tr><tr class="tot"><td>총 주문 금액</td><td></td><td class="num">${nW(sum.total)}원</td></tr></tfoot></table>
      <div class="ord-ship"><b>이지몰 아이디</b> ${esc(ship.mall_id)}<br><b>배송지</b> ${esc(ship.ship_name)} · ${esc(ship.ship_phone)}<br>[${esc(ship.zip)}] ${esc(ship.addr1)} ${esc(ship.addr2)}${ship.ship_memo ? `<br><small class="muted">메모: ${esc(ship.ship_memo)}</small>` : ''}</div>
    </section>
    <form class="card ord-form" id="oPay"><h3>결제·증빙</h3>
      <div class="pay-kind"><button type="button" data-pk="pre" class="${pay.kind !== 'post' ? 'on' : ''}"><b>선결제</b><small>지금 입금·카드 결제 후 증빙 첨부</small></button>
        <button type="button" data-pk="post" class="${pay.kind === 'post' ? 'on' : ''}"><b>후결제</b><small>증빙 없이 바로 주문</small></button></div>
      <div class="pay-post"><div class="ord-note">후결제로 주문합니다. 결제는 본사 담당자 안내에 따라 나중에 진행됩니다.</div></div>
      <div class="pay-pre">
      ${set.pay_notice ? `<div class="ord-note">${md(set.pay_notice)}</div>` : ''}
      <div class="seg"><label><input type="radio" name="pay_method" value="bank" ${pay.pay_method !== 'card' ? 'checked' : ''}> 계좌이체</label><label><input type="radio" name="pay_method" value="card" ${pay.pay_method === 'card' ? 'checked' : ''}> 신용카드</label></div>
      <div class="pay-bank">
        <div class="row2"><label class="field"><span><em class="rq req">필수</em>입금자명</span><input name="payer_name" maxlength="30" value="${esc(pay.payer_name)}"></label>
          <label class="field"><span><em class="rq req">필수</em>입금일</span><input type="date" name="pay_date" value="${esc(pay.pay_date)}"></label></div>
        <label class="field"><span><em class="rq req">필수</em>입금 금액</span><input name="pay_amount" inputmode="numeric" value="${esc(pay.pay_amount || nW(sum.total))}"></label>
      </div>
      <label class="field"><span><em class="rq req">필수</em><span class="proof-lbl">이체 확인증</span> (사진·PDF)</span><input type="file" name="proof" accept="image/*,.pdf"></label>
      <p class="muted small">증빙은 우리 대리점 계정과 본사만 볼 수 있습니다.</p>
      </div>
    </form></div>` + bar('<button type="button" class="btn" id="oPrev">이전</button>', '<button type="button" class="btn primary" id="oSubmit">주문 제출</button>');
  bindHead();
  const f = main.querySelector('#oPay');
  const syncPay = () => {
    const post = pay.kind === 'post', card = f.querySelector('[name=pay_method]:checked').value === 'card';
    f.querySelectorAll('[data-pk]').forEach((b) => b.classList.toggle('on', b.dataset.pk === (post ? 'post' : 'pre')));
    f.querySelector('.pay-pre').hidden = post; f.querySelector('.pay-post').hidden = !post;
    f.querySelector('.pay-bank').hidden = card; f.querySelector('.proof-lbl').textContent = card ? '카드 전표' : '이체 확인증';
    main.querySelector('#oSubmit').textContent = post ? '후결제로 주문' : '주문 제출';
  };
  f.querySelectorAll('[data-pk]').forEach((b) => b.onclick = () => { pay.kind = b.dataset.pk; syncPay(); });
  f.querySelectorAll('[name=pay_method]').forEach((r) => r.onchange = syncPay); syncPay();
  f.pay_amount.oninput = () => { const d = f.pay_amount.value.replace(/\D/g, ''); f.pay_amount.value = d ? Number(d).toLocaleString('ko-KR') : ''; };
  const keep = () => { const v = form(f); delete v.proof; Object.assign(pay, v); };   // pay.kind는 버튼으로 따로 보관
  main.querySelector('#oPrev').onclick = () => { keep(); st.oStep = 2; render(); };
  main.querySelector('#oSubmit').onclick = async (e) => {
    keep();
    const post = pay.kind === 'post', card = !post && pay.pay_method === 'card', file = post ? null : f.proof.files[0];
    const amt = post ? null : Number(String(pay.pay_amount).replace(/\D/g, '')) || null;
    if (!post) {
      if (!card && !String(pay.payer_name).trim()) return toast('입금자명을 입력해 주세요.', true);
      if (!card && !amt) return toast('입금 금액을 입력해 주세요.', true);
      if (!file) return toast(card ? '카드 전표를 올려 주세요.' : '이체 확인증을 올려 주세요.', true);
      if (file.size > 15 * 1024 * 1024) return toast('파일은 15MB까지 올릴 수 있습니다.', true);
      if (!card && amt !== sum.total && !confirm(`입금 금액(${nW(amt)}원)이 주문 금액(${nW(sum.total)}원)과 다릅니다. 이대로 제출할까요?`)) return;
    } else if (!confirm(`후결제로 주문할까요? (합계 ${nW(sum.total)}원)`)) return;
    const btn = e.target; btn.disabled = true; btn.textContent = '제출 중…';
    try {
      let path = null;
      if (file) {
        const ext = (file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
        path = `${me.agency_code}/orders/${crypto.randomUUID()}${ext}`;
        const up = await sb.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'application/octet-stream' }); if (up.error) throw up.error;
      }
      const row = { agency_code: me.agency_code, items: lines.map((l) => ({ product_id: l.p.id, qty: l.q })),
        mall_id: String(ship.mall_id || '').trim(), ship_name: ship.ship_name.trim(), ship_phone: ship.ship_phone, ship_phone2: ship.ship_phone2 || '', zip: ship.zip, addr1: ship.addr1, addr2: (ship.addr2 || '').trim(), ship_memo: (ship.ship_memo || '').trim(),
        pay_method: post ? 'post' : card ? 'card' : 'bank', payer_name: post || card ? '' : pay.payer_name.trim(), pay_amount: post || card ? null : amt, pay_date: post || card ? null : pay.pay_date || null, proof_path: path, proof_name: file ? file.name : null };
      const { data, error } = await sb.from('orders').insert(row).select('id,total').single();
      if (error) { if (path) await sb.storage.from(BUCKET).remove([path]); throw error; }
      st.oCart = {}; ordSaveCart({}); st.oShip = null; st.oPay = null; st.oStep = 1; st.oView = 'list'; bustBadges();
      toast(`주문 #${data.id} 접수 완료 — 합계 ${nW(data.total)}원`); render();
    } catch (er) { fail(er); btn.disabled = false; btn.textContent = '주문 제출'; }
  };
}

// ---------- 본사: 장비 주문 관리 ----------
async function viewOrdersAdmin(main) {
  const [S, P, O] = await Promise.all([
    sb.from('order_settings').select('*').eq('id', 1).maybeSingle(),
    sb.from('order_products').select('*').order('sort').order('id'),
    sb.from('orders').select('*').order('created_at', { ascending: false }).limit(1000),
  ]);
  if (S.error) { main.innerHTML = '<div class="card empty">장비 주문 DB(v40)가 아직 적용되지 않았습니다.</div>'; return; }
  const set = S.data || {}, prods = P.data || [], all = O.data || [];
  const sec = st.oaSec || 'orders', f = ['unsent', 'sent', 'canceled', 'all'].includes(st.oaF) ? st.oaF : 'unsent';
  const OF = { unsent: (o) => o.status !== 'canceled' && !o.mailed_at, sent: (o) => o.status !== 'canceled' && !!o.mailed_at, canceled: (o) => o.status === 'canceled', all: () => true };
  const cnt = (k) => all.filter(OF[k]).length;
  const list = all.filter(OF[f]), unsent = all.filter(OF.unsent);
  const dtl = (v) => (v ? new Date(new Date(v).getTime() + 9 * 3600e3).toISOString().slice(0, 16) : '');
  const tabs = `<div class="bar"><h2>장비 주문</h2><span class="muted small">주문 기간 ${esc(ordPeriod(set))}</span></div>
    <div class="seg ord-seg">${[['orders', `주문 ${all.length}`], ['products', `상품·가격 ${prods.length}`], ['settings', '기간·안내']].map(([k, l]) => `<button type="button" class="${sec === k ? 'on' : ''}" data-oa="${k}">${l}</button>`).join('')}</div>`;
  const bindTabs = () => main.querySelectorAll('[data-oa]').forEach((b) => b.onclick = () => { st.oaSec = b.dataset.oa; render(); });

  if (sec === 'settings') {
    main.innerHTML = tabs + `<form class="card ord-form" id="oaSet">
      <label class="field"><span>메뉴 제목</span><input name="title" value="${esc(set.title || '장비 주문')}" maxlength="30"></label>
      <div class="row2"><label class="field"><span>주문 시작</span><input type="datetime-local" name="open_from" value="${dtl(set.open_from)}"></label>
        <label class="field"><span>주문 종료 <small>(비우면 계속)</small></span><input type="datetime-local" name="open_to" value="${dtl(set.open_to)}"></label></div>
      <label class="field"><span>결제 안내 <small>(입금 계좌 등 · 결제 단계에 표시)</small></span><textarea name="pay_notice" rows="4">${esc(set.pay_notice || '')}</textarea></label>
      <label class="field"><span>배송 안내 <small>(출고 시간 등 · 배송지 단계에 표시)</small></span><textarea name="ship_notice" rows="3">${esc(set.ship_notice || '')}</textarea></label>
      <p class="muted small">주문 기간에만 대리점 메뉴에 '${esc(set.title || '장비 주문')}'이 보입니다. 기간이 지나도 대리점은 내 주문 내역을 볼 수 있습니다.</p>
      <button class="btn primary">저장</button></form>`;
    bindTabs();
    main.querySelector('#oaSet').onsubmit = async (e) => {
      e.preventDefault(); const v = form(e.target);
      const toIso = (x) => (x ? new Date(x).toISOString() : null);
      const { error } = await sb.from('order_settings').update({ title: v.title || '장비 주문', open_from: toIso(v.open_from), open_to: toIso(v.open_to), pay_notice: v.pay_notice, ship_notice: v.ship_notice, updated_at: new Date().toISOString() }).eq('id', 1);
      if (error) return fail(error); bustBadges(); toast('저장했습니다.'); render();
    };
    return;
  }

  if (sec === 'products') {
    const row = (p) => `<tr data-pid="${p.id || ''}">
      <td><input name="category" value="${esc(p.category || '')}" placeholder="분류"></td><td><input name="name" list="omNames" value="${esc(p.name || '')}" placeholder="상품명" required></td>
      <td><input name="spec" list="omOpts" value="${esc(p.spec || '')}" placeholder="옵션상세명"></td><td><input name="price" inputmode="numeric" value="${p.price != null ? nW(p.price) : ''}" class="num" placeholder="0"></td>
      <td><select name="vat_included"><option value="1" ${p.vat_included !== false ? 'selected' : ''}>포함</option><option value="0" ${p.vat_included === false ? 'selected' : ''}>별도</option></select></td>
      <td><input name="max_qty" inputmode="numeric" value="${p.max_qty ?? 999}" class="num"></td><td><input name="sort" inputmode="numeric" value="${p.sort ?? 0}" class="num"></td>
      <td><label class="sw"><input type="checkbox" name="active" ${p.active !== false ? 'checked' : ''}> 판매</label></td>
      <td><button type="button" class="btn small primary" data-psave>저장</button></td></tr>`;
    const master = await fetch('order-master.json').then((r) => r.json()).catch(() => []);
    const names = [...new Set(master.map((m) => m[0]))];
    main.innerHTML = tabs + `<datalist id="omNames">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist><datalist id="omOpts"></datalist>
      <p class="muted small">기종명·옵션은 출고요청 양식(상품정보)과 <b>똑같이</b> 적어야 양식 엑셀이 맞게 나옵니다. 칸을 누르면 목록에서 고를 수 있습니다.</p>
      <section class="card"><div class="tbl-scroll"><table class="tbl ord-ptbl"><thead><tr><th>분류</th><th>상품명</th><th>옵션상세명</th><th class="num">단가</th><th>부가세</th><th class="num">최대 수량</th><th class="num">순서</th><th>판매</th><th></th></tr></thead>
      <tbody>${prods.map(row).join('')}${row({})}</tbody></table></div>
      <p class="muted small">맨 아래 빈 줄에 입력하고 [저장]하면 상품이 추가됩니다. 판매를 끄면 대리점 화면에서 사라집니다(지난 주문은 그대로).</p></section>`;
    bindTabs();
    main.querySelectorAll('[data-psave]').forEach((b) => b.onclick = async () => {
      const tr = b.closest('tr'), g = (n) => tr.querySelector(`[name=${n}]`);
      const v = { category: g('category').value.trim(), name: g('name').value.trim(), spec: g('spec').value.trim(), price: Number(g('price').value.replace(/\D/g, '')),
        vat_included: g('vat_included').value === '1', max_qty: Number(g('max_qty').value) || 999, sort: Number(g('sort').value) || 0, active: g('active').checked };
      if (!v.name) return toast('기종명을 입력해 주세요.', true);
      if (!g('price').value.trim()) return toast('단가를 입력해 주세요.', true);
      const q = tr.dataset.pid ? sb.from('order_products').update(v).eq('id', tr.dataset.pid) : sb.from('order_products').insert(v);
      const { error } = await q; if (error) return fail(error); toast('저장했습니다.'); render();
    });
    main.querySelectorAll('[name=price]').forEach((i) => i.oninput = () => { const d = i.value.replace(/\D/g, ''); i.value = d ? Number(d).toLocaleString('ko-KR') : ''; });
    // 옵션 목록: 그 줄의 상품명에 맞는 옵션만
    main.querySelectorAll('[name=spec]').forEach((i) => i.onfocus = () => {
      const nm = i.closest('tr').querySelector('[name=name]').value.trim();
      main.querySelector('#omOpts').innerHTML = master.filter((m) => m[0] === nm && m[1]).map((m) => `<option value="${esc(m[1])}">`).join('');
    });
    return;
  }

  const to = safeLS.get('portal_order_mailto') || ORDER_MAIL_TO;
  main.innerHTML = tabs + `<div class="oa-sum">
      <button type="button" class="oa-tile un ${f === 'unsent' ? 'on' : ''}" data-of="unsent"><span>메일 보낼 주문</span><b>${cnt('unsent')}<small>건</small></b></button>
      <button type="button" class="oa-tile ok ${f === 'sent' ? 'on' : ''}" data-of="sent"><span>메일 보낸 주문</span><b>${cnt('sent')}<small>건</small></b></button></div>
    <button type="button" class="btn primary oa-mail" id="oaMail" ${unsent.length ? '' : 'disabled'}>${unsent.length ? `담당자에게 메일 보내기 · ${unsent.length}건` : '보낼 주문이 없습니다'}</button>
    <div class="oa-to">받는 사람 <button type="button" class="linkish" id="oaTo">${esc(to)}</button></div>
    <div class="oa-sub"><div class="chips">${[['canceled', '취소'], ['all', '전체']].map(([k, l]) => `<button class="chip ${f === k ? 'on' : ''}" data-of="${k}">${l} ${cnt(k)}</button>`).join('')}</div>
      <span class="grow"></span><button type="button" class="btn small ghost" id="oaXls" ${list.length ? '' : 'disabled'}>엑셀</button><button type="button" class="btn small ghost" id="oaTpl" ${list.length ? '' : 'disabled'}>출고요청 양식</button></div>
    <h3 class="oa-lh">${{ unsent: '메일 보낼 주문', sent: '메일 보낸 주문', canceled: '취소된 주문', all: '전체 주문' }[f]} <span>${list.length}건</span></h3>
    ${list.length ? `<div class="ord-list">${list.map((o) => `<section class="card ord-card oa-c ${o.status === 'canceled' ? 'cx' : o.mailed_at ? 'sent' : 'un'}">
      <div class="ord-ch"><div class="oa-ag"><b>${esc(agencyName(o.agency_code))}</b><span>#${o.id} · ${esc(o.agency_code)} · ${fmt(o.created_at).slice(5, 16)} · ${esc(o.orderer)}</span></div>${ordMailChip(o)}</div>
      <div class="ord-items">${(o.items || []).map((i) => `<div><span>${esc(i.name)}${i.spec ? ` <small class="muted">${esc(i.spec)}</small>` : ''}</span><span>${nW(i.qty)}개</span><b>${nW(i.amount)}</b></div>`).join('')}</div>
      <div class="ord-tot">합계 <b>${nW(o.total)}원</b> <small class="muted">(공급가 ${nW(o.supply)} + 부가세 ${nW(o.vat)})</small></div>
      <div class="ord-meta"><span>이지몰 ID <b>${esc(o.mall_id || '-')}</b></span><span>받는 분 ${esc(o.ship_name)} · ${esc(o.ship_phone)}${o.ship_phone2 ? ` / ${esc(o.ship_phone2)}` : ''}</span><span>[${esc(o.zip)}] ${esc(o.addr1)} ${esc(o.addr2)}${o.ship_memo ? ` · 메모: ${esc(o.ship_memo)}` : ''}</span>
        <span>${o.pay_method === 'post' ? '<b>후결제</b>' : o.pay_method === 'card' ? '선결제 · 신용카드' : `선결제 · 계좌이체 · 입금자 ${esc(o.payer_name)} · ${nW(o.pay_amount)}원 · ${esc(o.pay_date || '')}${o.pay_amount && o.pay_amount !== o.total ? ' <b class="hl">금액 다름</b>' : ''}`}${o.proof_path ? ` · <button type="button" class="linkish" data-pv="${esc(o.proof_path)}" data-name="${esc(o.proof_name || '증빙')}">증빙 보기</button>` : ''}</span>
        ${o.invoice_no ? `<span class="ord-inv">${esc(o.courier || '택배')} 송장번호 <b>${esc(o.invoice_no)}</b></span>` : ''}${o.admin_memo ? `<span class="muted">본사 메모: ${esc(o.admin_memo)}</span>` : ''}</div>
      <div class="ord-act">${o.status === 'canceled' ? '' : o.mailed_at ? `<span class="muted small">${esc(o.mailed_by || '')}</span><button type="button" class="btn small" data-ounmail="${o.id}">안 보냄으로 되돌리기</button>` : `<button type="button" class="btn small" data-omail="${o.id}">보냄으로 표시</button>`}
        ${o.status !== 'canceled' ? `<button type="button" class="btn small danger" data-ocx="${o.id}">취소</button>` : ''}</div>
    </section>`).join('')}</div>` : '<div class="card empty">해당 주문이 없습니다.</div>'}`;
  bindTabs(); bindDownloads(main);
  main.querySelectorAll('[data-of]').forEach((b) => b.onclick = () => { st.oaF = b.dataset.of; render(); });
  const setSt = async (id, patch, msg) => { const { error } = await sb.from('orders').update(patch).eq('id', id); if (error) return fail(error); bustBadges(); toast(msg); render(); };
  main.querySelectorAll('[data-ocx]').forEach((b) => b.onclick = () => { if (confirm(`주문 #${b.dataset.ocx}을(를) 취소할까요?`)) setSt(b.dataset.ocx, { status: 'canceled' }, '취소했습니다.'); });
  const mailer = () => me.contact_name || me.email || '';
  const markMailed = async (ids, on) => {
    const { error } = await sb.from('orders').update(on ? { mailed_at: new Date().toISOString(), mailed_by: mailer() } : { mailed_at: null, mailed_by: '' }).in('id', ids);
    if (error) return fail(error); bustBadges(); toast(on ? `${ids.length}건을 '메일 보냄'으로 표시했습니다.` : '메일 안 보냄으로 되돌렸습니다.'); render();
  };
  main.querySelectorAll('[data-omail]').forEach((b) => b.onclick = () => markMailed([Number(b.dataset.omail)], true));
  main.querySelectorAll('[data-ounmail]').forEach((b) => b.onclick = () => { if (confirm(`주문 #${b.dataset.ounmail}을(를) '메일 안 보냄'으로 되돌릴까요?`)) markMailed([Number(b.dataset.ounmail)], false); });
  // 출고요청 양식(주문정보엑셀파일)과 같은 칸으로 — 주문 한 줄(상품) = 엑셀 한 줄
  // 받은 양식 파일(templates/order-form.xlsm)을 그대로 열어 data 시트 3행부터 채움 — 다른 시트·매크로·서식은 그대로
  const tplBlob = async (src = list) => {
    const codes = [...new Set(src.map((o) => o.agency_code))];
    const [{ data: mp }, { unzipSync, zipSync, strFromU8, strToU8 }, url] = await Promise.all([
      sb.from('hq_agency_map').select('agency_code,mgr_name,team').in('agency_code', codes), import('./vendor/fflate.js'), signedUrl('templates/order-form.xlsm')]);
    const M = new Map((mp || []).map((x) => [x.agency_code, x]));
    const files = unzipSync(new Uint8Array(await (await fetch(url)).arrayBuffer()));
    // data 시트 파일 찾기 (workbook.xml → rels)
    const wbx = strFromU8(files['xl/workbook.xml']), rels = strFromU8(files['xl/_rels/workbook.xml.rels']);
    const rid = (wbx.match(/<sheet [^>]*name="data"[^>]*r:id="([^"]+)"/) || [])[1];
    const target = (rels.match(new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`)) || rels.match(new RegExp(`Target="([^"]+)"[^>]*Id="${rid}"`)) || [])[1];
    const path = `xl/${String(target || 'worksheets/sheet2.xml').replace(/^\/?xl\//, '')}`;
    let xml = strFromU8(files[path]);
    const X = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const cell = (col, r, v, st = 1) => (v === '' || v == null ? `<c r="${col}${r}" s="${st}"/>` : typeof v === 'number' ? `<c r="${col}${r}" s="${st}"><v>${v}</v></c>` : `<c r="${col}${r}" s="${st}" t="inlineStr"><is><t xml:space="preserve">${X(v)}</t></is></c>`);
    const COLS = 'ABCDEFGHIJKLMNOPQRSTUVW'.split('');
    let r = 3; const rows = [];
    for (const o of src.slice().sort((a, b) => a.id - b.id)) for (const i of o.items || []) {
      const m = M.get(o.agency_code) || {};
      const memo = [`파트너센터#${o.id}`, `받는분 ${o.ship_name}`, o.ship_phone2 ? `추가연락처 ${o.ship_phone2}` : '', o.ship_memo, o.pay_method === 'post' ? '후결제' : o.pay_method === 'card' ? '선결제(카드)' : '선결제(이체)'].filter(Boolean).join(' / ');
      const v = { C: fmt(o.created_at).slice(0, 10).replace(/\./g, '-'), H: 'M', J: m.team || '', K: m.mgr_name || '', L: o.agency_code, M: agencyName(o.agency_code), N: i.name, O: i.spec || '', P: Number(i.qty), Q: memo,
        R: o.addr1, S: o.addr2, T: o.ship_phone, U: o.zip, V: o.mall_id || '', W: o.status === 'paid' || o.status === 'shipped' ? 'Y' : 'N' };
      rows.push(`<row r="${r}" spans="1:26">${COLS.map((c) => cell(c, r, v[c] ?? '', c === 'R' || c === 'S' || c === 'U' ? 12 : c === 'N' || c === 'O' ? 13 : 1)).join('')}</row>`); r++;
    }
    xml = xml.replace(/<row r="3"[\s\S]*?<\/row>/, '').replace('</sheetData>', rows.join('') + '</sheetData>').replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:Z${Math.max(3, r - 1)}"/>`);
    files[path] = strToU8(xml);
    return new Blob([zipSync(files, { level: 6 })], { type: 'application/vnd.ms-excel.sheet.macroEnabled.12' });
  };
  const tplName = () => `주문정보엑셀파일_파트너센터_${todayStr().replace(/-/g, '')}.xlsm`;
  const save = (blob, name) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
  main.querySelector('#oaTo').onclick = () => {
    const v = prompt('출고요청을 받을 담당자 메일 주소 (여러 명은 쉼표로)', safeLS.get('portal_order_mailto') || ORDER_MAIL_TO);
    if (v == null) return; safeLS.set('portal_order_mailto', v.trim()); render();
  };
  main.querySelector('#oaTpl').onclick = async (e) => { const b = e.target; b.disabled = true; try { save(await tplBlob(), tplName()); } catch (er) { fail(er); } finally { b.disabled = false; } };
  main.querySelector('#oaMail').onclick = async (e) => {
    const to = safeLS.get('portal_order_mailto') || ORDER_MAIL_TO, ml = unsent.slice(), ids = ml.map((o) => o.id);
    const b = e.target; b.disabled = true;
    // 메일 창을 연 뒤 실제로 보냈는지 묻고 '메일 보냄' 표시
    const ask = () => modal('메일을 보냈나요?', `<p>보냈으면 아래 <b>${ml.length}건</b>을 '메일 보냄'으로 표시합니다.</p><p class="muted small">${ml.map((o) => `#${o.id} ${esc(agencyName(o.agency_code))}`).join(' · ')}</p>`,
      async () => { await markMailed(ids, true); }, '보냄으로 표시');
    try {
      const blob = await tplBlob(ml), name = tplName(), lines = ml.reduce((a, o) => a + (o.items || []).length, 0);
      const file = new File([blob], name, { type: blob.type });
      const subj = `[파트너센터] 장비 출고요청 ${todayStr()} (${ml.length}건 · ${lines}줄)`;
      const body = `안녕하세요.\n\n파트너센터로 접수된 장비 주문 ${ml.length}건(${lines}줄)의 출고요청 양식을 보내 드립니다.\n첨부 파일을 확인 부탁드립니다.\n\n${ml.slice(0, 30).map((o) => `- #${o.id} ${agencyName(o.agency_code)}(${o.agency_code}) ${nW(o.total)}원 ${o.pay_method === 'post' ? '후결제' : '선결제'}`).join('\n')}${ml.length > 30 ? `\n외 ${ml.length - 30}건` : ''}\n\n감사합니다.`;
      // 휴대폰: 공유 기능으로 파일까지 첨부해 메일 앱에 넘김 / PC: 파일을 받고 메일 창을 엶(첨부는 직접)
      if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: subj, text: `받는 사람: ${to}\n\n${body}` }); ask(); return; } catch (er) { if (er.name === 'AbortError') return; } }
      save(blob, name);
      location.href = `mailto:${encodeURIComponent(to).replace(/%2C/g, ',').replace(/%40/g, '@')}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body + '\n\n(첨부: ' + name + ' — 방금 내려받은 파일을 붙여 주세요)')}`;
      setTimeout(ask, 1200);
    } catch (er) { fail(er); } finally { b.disabled = false; }
  };
  main.querySelector('#oaXls').onclick = async (e) => {
    const btn = e.target; btn.disabled = true;
    try {
      const EJ = await loadExcelJS(), wb = new EJ.Workbook(), ws = wb.addWorksheet('주문');
      const cols = [['주문번호', 9], ['주문일시', 17], ['상태', 9], ['대리점코드', 9], ['대리점명', 18], ['주문자', 10], ['이지몰 ID', 14], ['분류', 10], ['기종명', 22], ['규격', 14], ['수량', 7], ['단가', 11], ['금액', 12], ['주문 합계', 12],
        ['받는 분', 10], ['연락처', 14], ['추가 연락처', 14], ['우편번호', 8], ['주소', 40], ['상세 주소', 22], ['배송 메모', 20], ['결제', 11], ['입금자', 10], ['입금액', 12], ['입금일', 11], ['택배사', 10], ['송장번호', 16]];
      ws.columns = cols.map(([h, w]) => ({ header: h, width: w }));
      for (const o of list) for (const i of o.items || []) ws.addRow([o.id, fmt(o.created_at).slice(0, 16), ORD_ST[o.status]?.[0] || o.status, o.agency_code, agencyName(o.agency_code), o.orderer, o.mall_id || '', i.category || '', i.name, i.spec || '', i.qty, i.price, i.amount, o.total,
        o.ship_name, o.ship_phone, o.ship_phone2, o.zip, o.addr1, o.addr2, o.ship_memo, o.pay_method === 'post' ? '후결제' : o.pay_method === 'card' ? '선결제·카드' : '선결제·이체', o.payer_name, o.pay_amount, o.pay_date || '', o.courier, o.invoice_no]);
      const h = ws.getRow(1); h.font = { bold: true, color: { argb: 'FFFFFFFF' } }; h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } }; h.height = 20;
      ['K', 'L', 'M', 'W'].forEach((c) => { ws.getColumn(c).numFmt = '#,##0'; });
      ws.views = [{ state: 'frozen', ySplit: 1 }]; ws.autoFilter = { from: 'A1', to: { row: 1, column: cols.length } };
      const buf = await wb.xlsx.writeBuffer(), a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      a.download = `장비주문_${todayStr()}_${f}.xlsx`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (er) { fail(er); } finally { btn.disabled = false; }
  };
}
