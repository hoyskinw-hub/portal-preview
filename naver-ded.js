// 'Npay connect 설치수수료 정산 … 지급차감분' 엑셀 → 실적월·대리점별 장비 지급차감 (사이트·일괄 등록 공용)
//   · 시트마다 '주문번호' 머리글 줄을 찾고, (지급차감 확정, 지급차감 일자) / (지급 확정, 지급 일자) 칸을 읽음
//   · 일자(26.11.25) → 실적월 = 두 달 전 (2026-09). 오늘보다 뒤인 일자는 '예정'으로 빼 둠
//   · devs: 이 파일이 관리하는 장비(하나시스 고유번호) — 네이버 설치수수료 대신 차감 금액을 씀
const T = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const ymd = (v) => {
  if (v == null || v === '') return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = T(v);
  let m = s.match(/^(\d{2})\.(\d{1,2})\.(\d{1,2})$/); if (m) return `20${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(20\d{2})(\d{2})(\d{2})$/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return '';
};
const minus2 = (d) => { let y = +d.slice(0, 4), mo = +d.slice(5, 7) - 2; if (mo < 1) { mo += 12; y--; } return `${y}-${String(mo).padStart(2, '0')}`; };
const num = (v) => (typeof v === 'number' ? v : /^-?[\d,]+$/.test(T(v)) ? Number(T(v).replace(/,/g, '')) : null);

export function parseNaverDed(XLSX, data, today = new Date().toISOString().slice(0, 10)) {
  const wb = XLSX.read(data, { type: 'array', cellDates: true, dense: true });
  const out = new Map();          // month → { month, pay_date, agencies: Map(code → {name,team,mgr,rows}) }
  const devs = new Map();         // dev → agency_code
  const skipped = new Map();      // pay_date → {rows, amt, why}
  const sheets = [];
  for (const sn of wb.SheetNames) {
    const A = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: null, raw: true });
    const hr = A.findIndex((r, i) => i < 10 && (r || []).some((c) => T(c) === '주문번호'));
    if (hr < 0) continue;
    const H = A[hr].map(T), col = (...ns) => { for (const n of ns) { const i = H.indexOf(n); if (i >= 0) return i; } return -1; };
    const pairs = [['지급차감 확정(VAT별도)', '지급차감 일자'], ['지급 확정(VAT별도)', '지급 일자']].map(([a, d]) => [col(a), col(d)]).filter(([a, d]) => a >= 0 && d >= 0);
    const C = { code: col('대리점코드'), name: col('대리점명'), team: col('팀'), mgr: col('담당자'), ship: col('출고일자'), model: col('옵션상세명', '출고기종'),
      kicc: col('KICC 고유번호(후)'), hana: col('하나시스 고유번호'), m: col('가맹점명'), b: col('가맹점 사업자번호'), pre: col('선결제여부'), inst: col('설치여부'),
      f: col('첫결제일'), note: H.findIndex((h) => /사유/.test(h)) };
    const isMain = H.includes('지급차감 확정(VAT별도)') && H.includes('지급차감 일자');
    let used = 0;
    for (let i = hr + 1; i < A.length; i++) {
      const r = A[i]; if (!r || !T(r[0])) continue;
      const code = T(r[C.code]); if (!code) continue;
      const dev = T(r[C.hana]) || T(r[C.kicc]);
      if (isMain && dev) devs.set(dev, code);
      for (const [ai, di] of pairs) {
        const a = num(r[ai]), pd = ymd(r[di]);
        if (a == null) continue;
        if (dev) devs.set(dev, code);
        if (!pd) continue;
        if (pd > today) { const s = skipped.get(pd) || { rows: 0, amt: 0, why: '예정(지급 전)' }; s.rows++; s.amt += a; skipped.set(pd, s); continue; }
        const month = minus2(pd);
        if (!out.has(month)) out.set(month, { month, pay_date: pd, agencies: new Map() });
        const M = out.get(month);
        if (!M.agencies.has(code)) M.agencies.set(code, { code, name: T(r[C.name]), team: T(r[C.team]), mgr: T(r[C.mgr]), rows: [] });
        const fp = ymd(r[C.f]);
        M.agencies.get(code).rows.push({ m: T(r[C.m]), b: T(r[C.b]), f: fp, d: dev, a, p: T(r[C.pre]).replace('결제', ''), i: T(r[C.inst]), n: C.note >= 0 ? T(r[C.note]) : '', sd: ymd(r[C.ship]), md: T(r[C.model]) });
        used++;
      }
    }
    sheets.push({ name: sn, rows: used });
  }
  const months = [...out.values()].sort((a, b) => a.month.localeCompare(b.month)).map((M) => {
    const ags = [...M.agencies.values()];
    return { ...M, agencies: ags, rows: ags.reduce((s, a) => s + a.rows.length, 0), amt: ags.reduce((s, a) => s + a.rows.reduce((t, x) => t + x.a, 0), 0) };
  });
  return { months, devs, skipped: [...skipped].map(([pay_date, s]) => ({ pay_date, ...s })).sort((a, b) => a.pay_date.localeCompare(b.pay_date)), sheets };
}

// 저장: 장비 목록 교체 → 달마다 차감 교체 → naver_ded_finish(달) 재계산. 네이버 정산이 없는 달은 건너뜀
export async function saveNaverDed(sb, P, { file = '', onStep = () => {} } = {}) {
  const { data: have, error } = await sb.from('naver_settle_months').select('month'); if (error) throw error;
  const hasM = new Set((have || []).map((x) => x.month)), log = [];
  onStep('장비 목록 정리');
  let r = await sb.from('naver_ded_dev').delete().neq('dev', ''); if (r.error) throw r.error;
  const dv = [...P.devs].map(([dev, agency_code]) => ({ dev, agency_code }));
  for (let i = 0; i < dv.length; i += 2000) { onStep(`장비 목록 ${i}/${dv.length}`); r = await sb.from('naver_ded_dev').insert(dv.slice(i, i + 2000)); if (r.error) throw r.error; }
  for (const M of P.months) {
    if (!hasM.has(M.month)) { log.push({ ...M, applied: false }); continue; }
    onStep(`${M.month} 저장`);
    r = await sb.from('naver_settle_ded').delete().eq('month', M.month); if (r.error) throw r.error;
    let batch = [], size = 0;
    const flush = async () => { if (!batch.length) return; const x = await sb.from('naver_settle_ded').insert(batch); if (x.error) throw x.error; batch = []; size = 0; };
    for (const a of M.agencies) { batch.push({ month: M.month, agency_code: a.code, pay_date: M.pay_date, name: a.name, team: a.team, mgr: a.mgr, rows: a.rows }); size += a.rows.length; if (size > 5000) await flush(); }
    await flush();
    r = await sb.rpc('naver_ded_finish', { m: M.month }); if (r.error) throw r.error;
    r = await sb.from('naver_settle_months').update({ ded_date: M.pay_date, ded_file: file, ded_at: new Date().toISOString() }).eq('month', M.month); if (r.error) throw r.error;
    log.push({ ...M, applied: true });
  }
  return log;
}
