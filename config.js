// 다른 사이트가 이 화면을 몰래 액자(iframe)로 띄워 클릭을 유도하는 공격(클릭재킹) 막기
if (window.top !== window.self) { try { window.top.location = window.self.location.href; } catch (e) { document.documentElement.style.display = 'none'; } }
// ============================================================
//  사이트 설정 — Supabase 대시보드 > Project Settings > API 에서 복사
//  (anon public 키는 공개돼도 되는 키입니다. service_role 키는 절대 여기에 넣지 마세요)
// ============================================================
window.PORTAL_CONFIG = {
  SUPABASE_URL: 'https://vlbkcunoxwacxlbhxpgk.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZsYmtjdW5veHdhY3hsYmh4cGdrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2NjYwMjQsImV4cCI6MjExMTI0MjAyNH0.PNHj47FUV4cNrWqFHbjeK7JXEbCzes4XxUk8FjPrSvE',
  SITE_TITLE: 'KICC 파트너센터',
  SITE_SUBTITLE: '',
  // 개설 원본 서류 우편 받는 곳 (개설 신청 화면·발송 목록에 표시)
  MAIL_TO: '(04513) 서울특별시 중구 세종대로 39, 대한상공회의소 7층 한국정보통신㈜ 채널영업2팀 황선욱 과장 앞',
};
