// =====================================================================
//  네이버 커넥트 정산 엑셀(본사 수령 원본) → 대리점별 요약 + 가맹점 상세
//  · 달마다 시트·항목 이름이 바뀌어서 제목/머리글 낱말로 찾아 읽음
//  · 첫 시트 '집계' = 대리점별 항목 공급가액, 나머지 시트 = 가맹점 상세
//  · 설치수수료는 장비값(30.5만)과 상계 → 최종 = 지급 합계 + 설치수수료 − 장비값 (+ 본사 조정)
// =====================================================================
export const EQUIP_PRICE = 305000;

const S = (v) => (v == null ? '' : String(v)).trim();
const N = (v) => { if (typeof v === 'number') return v; const t = S(v).replace(/[,\s원]/g, ''); return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null; };
const pad = (n) => String(n).padStart(2, '0');
function D(v) {
  if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  const m = /(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})/.exec(S(v));
  return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : null;
}

function kindOf(title) {
  const t = title.replace(/\s/g, '');
  if (/^설치수수료/.test(t)) return 'install';
  if (/누적/.test(t)) return null;            // 누적설치 인센티브 표는 집계에 이미 있음
  if (/특별/.test(t)) return 'special';
  if (/유지보수|거래내역/.test(t)) return 'maint';
  return 'excellent';                          // 설치내역·인센티브·부스팅·우수대리점
}
export const KIND_LABEL = { install: '설치수수료', excellent: '우수·부스팅', special: '특별 인센티브', maint: '유지보수료' };
const AMT_COL = {
  install: [/^설치수수료$/],
  special: [/특별인센티브/],
  maint: [/^최종 ?지급$/, /^유지보수료\(1\+2\)$/, /^유지보수료\(VAT별도\)$/, /^유지보수료$/],
  excellent: [/^우수대리점$/, /^부스팅인센티브/, /^부스팅$/],
};
const find = (h, res) => { for (const re of res) { for (let i = h.length - 1; i >= 0; i--) if (re.test(h[i])) return i; } return -1; };

function readSummary(rows) {
  const period = S(rows[0]?.find((c) => /정산 기준일/.test(S(c)))).replace(/.*:\s*/, '');
  const pm = /(\d{2})\.(\d{2})\.\d{2}/.exec(period);
  const month = pm ? `20${pm[1]}-${pm[2]}` : null;
  const h1 = rows[1] || [], h2 = rows[2] || [];
  const col = (re) => h1.findIndex((c) => re.test(S(c)));
  const cName = col(/^대리점명$/), cMgr = col(/담당자/), cTeam = col(/^(팀|부서)$/);
  const groups = []; let cur = null;
  for (let i = 5; i < Math.max(h1.length, h2.length); i++) {
    if (S(h1[i])) { cur = { label: S(h1[i]).replace(/\s+/g, ' '), cols: {} }; groups.push(cur); }
    if (cur && S(h2[i])) cur.cols[S(h2[i])] = i;
  }
  const items = groups.filter((g) => g.label !== '합계' && g.cols['공급가액'] != null);
  const tot = groups.find((g) => g.label === '합계');
  const agencies = {};
  for (const r of rows.slice(3)) {
    const code = N(r[1]); if (code == null) continue;
    const it = items.map((g) => {
      const cnt = N(r[g.cols['가맹점수'] ?? g.cols['대상(건)'] ?? -1]);
      const round = N(r[g.cols['지급 차수'] ?? -1]);
      return { label: g.label, cnt: cnt || 0, round: round || 0, amt: N(r[g.cols['공급가액']]) || 0 };
    });
    const pay = tot ? N(r[tot.cols['공급가액']]) || 0 : it.reduce((a, x) => a + x.amt, 0);
    const pay_vat = tot && tot.cols['부가세'] != null ? N(r[tot.cols['부가세']]) || 0 : Math.round(pay * 0.1);
    agencies[String(code)] = { code: String(code), name: S(r[cName]), mgr: S(r[cMgr]), team: S(r[cTeam]), items: it, pay, pay_vat };
  }
  return { month, period, agencies };
}

function readDetail(title, rows) {
  const kind = kindOf(title); if (!kind) return [];
  const hi = rows.findIndex((r) => (r || []).slice(0, 3).some((c) => S(c) === '대리점코드')); if (hi < 0) return [];
  const h = rows[hi].map(S), c0 = h.indexOf('대리점코드'), ix = (...names) => { for (const n of names) { const i = h.indexOf(n); if (i >= 0) return i; } return -1; };
  const cAmt = find(h, AMT_COL[kind]); if (cAmt < 0) return [];
  const cM = ix('가맹점명'), cB = ix('가맹점 사업자번호'), cDev = ix('단말기 고유번호', '설치된 단말기 시리얼번호', '결제단말기 시리얼번호');
  const cFirst = ix('단말기 첫 결제일', '첫 결제일(보정)', '첫 결제일', '가맹점 첫 결제일');
  const cPayAmt = ix('가맹점 결제합계'), cPayCnt = ix('가맹점 건수합계');
  const amtCols = h.map((x, i) => (/결제액$/.test(x) && i < cAmt ? i : -1)).filter((i) => i >= 0);
  const cntCols = h.map((x, i) => (/결제 건수$/.test(x) ? i : -1)).filter((i) => i >= 0);
  const cNote = h.length > cAmt + 1 ? cAmt + 1 : -1;   // 금액 오른쪽 이름 없는 칸 = 사유
  const label = kind === 'special' ? title.replace(/\s+/g, ' ') : KIND_LABEL[kind];
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const code = N(r[c0]), amt = N(r[cAmt]);
    if (code == null || amt == null || amt === 0) continue;
    const payAmt = cPayAmt >= 0 ? N(r[cPayAmt]) : amtCols.reduce((a, i) => a + (N(r[i]) || 0), 0);
    const payCnt = cPayCnt >= 0 ? N(r[cPayCnt]) : cntCols.reduce((a, i) => a + (N(r[i]) || 0), 0);
    out.push({ agency_code: String(code), kind, label, merchant: S(r[cM]), biz_no: S(r[cB]), first_pay: D(r[cFirst]), device: S(r[cDev]),
      amount: amt, pay_amt: payAmt || 0, pay_cnt: payCnt || 0, note: cNote >= 0 && !h[cNote] ? S(r[cNote]) : '' });
  }
  return out;
}

// 설치수수료 → 장비 상계: 27만/25만 = 설치 1대(장비값 부과), 그 밖(회수 −, 예외지급 2만 등) = 수수료만
export function installCalc(rows) {
  let units = 0, fee = 0, other = 0;
  for (const d of rows) { fee += d.amount; if (d.amount === 270000 || d.amount === 250000) units++; else other++; }
  return { units, fee, other, equip: units * EQUIP_PRICE };
}

export function parseNaverSettle(XLSX, data) {
  const wb = XLSX.read(data, { type: 'array', cellDates: true });
  const rowsOf = (n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: null });
  const first = wb.SheetNames.find((n) => /집계/.test(n)) || wb.SheetNames[0];
  const sum = readSummary(rowsOf(first));
  if (!sum.month) throw new Error("'집계' 시트에서 정산 기준일을 찾지 못했습니다.");
  const detail = [], sheets = [];
  for (const n of wb.SheetNames) {
    if (n === first) continue;
    const ds = readDetail(n, rowsOf(n)); detail.push(...ds);
    sheets.push({ name: n, kind: kindOf(n), rows: ds.length, amount: ds.reduce((a, x) => a + x.amount, 0) });
  }
  for (const a of Object.values(sum.agencies)) {
    const ins = installCalc(detail.filter((d) => d.agency_code === a.code && d.kind === 'install'));
    Object.assign(a, { inst_units: ins.units, inst_fee: ins.fee, inst_other: ins.other, equip: ins.equip, final: a.pay + ins.fee - ins.equip });
  }
  // 집계에 없는데 상세(설치수수료)만 있는 대리점
  for (const d of detail) if (!sum.agencies[d.agency_code]) {
    const ins = installCalc(detail.filter((x) => x.agency_code === d.agency_code && x.kind === 'install'));
    sum.agencies[d.agency_code] = { code: d.agency_code, name: '', mgr: '', team: '', items: [], pay: 0, pay_vat: 0, inst_units: ins.units, inst_fee: ins.fee, inst_other: ins.other, equip: ins.equip, final: ins.fee - ins.equip };
  }
  return { ...sum, detail, sheets };
}
