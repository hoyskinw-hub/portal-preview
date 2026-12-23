// 'Npay connect 설치수수료 정산 … 지급차감분' 엑셀 → 실적월·대리점별 장비 지급차감 (사이트·일괄 등록 공용)
//   · 시트마다 '주문번호' 머리글 줄을 찾고, (지급차감 확정, 지급차감 일자) / (지급 확정, 지급 일자) 칸을 읽음
//   · 일자(26.11.25) → 실적월 = 두 달 전 (2026-09). 오늘보다 뒤인 일자는 '예정'으로 빼 둠
//   · Npay 시트(장비 1대 = 1줄, 계속 덮어쓰는 표)의 금액 기준 (12/23 사용자 확인 — 실제 발송 정산서 4건과 전부 일치)
//       지난 지급일 = '26.11.25 정산분' 같은 칸의 금액 (확정·일자 칸은 나중 금액으로 덮어써지므로 쓰면 안 됨)
//       이번 지급일 = '정산 대상' 표시된 줄의 확정 금액 (일자가 옛 날짜로 남은 소급분 포함 → s: 원래 지급일)
//       칸이 비어 있는 줄만 확정·일자를 씀. '대리점' 시트 합계와 대조한 결과는 check로 돌려줌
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
  let cur = '';                    // 이번 지급일 ('정산 대상' 줄의 가장 늦은 일자)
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
    const SC = H.map((h, i) => [(h.match(/^(\d{2}\.\d{2}\.\d{2}) 정산분$/) || [])[1], i]).filter((x) => x[0]).map(([h, i]) => [ymd(h), i]).filter(([d]) => d <= today);
    const tc = isMain && SC.length ? H.indexOf('정산 대상') : -1, [ma, md] = pairs[0] || [];
    const lastCol = SC.reduce((m, [d]) => (d > m ? d : m), '');
    if (tc >= 0) for (let i = hr + 1; i < A.length; i++) { const r = A[i], d = r && T(r[tc]) && num(r[ma]) != null ? ymd(r[md]) : ''; if (d > lastCol && d <= today && d > cur) cur = d; }
    const add = (r, code, dev, pd, a, x = {}) => {
      const month = minus2(pd);
      if (!out.has(month)) out.set(month, { month, pay_date: pd, agencies: new Map() });
      const M = out.get(month);
      if (!M.agencies.has(code)) M.agencies.set(code, { code, name: T(r[C.name]), team: T(r[C.team]), mgr: T(r[C.mgr]), rows: [] });
      M.agencies.get(code).rows.push({ m: T(r[C.m]), b: T(r[C.b]), f: ymd(r[C.f]), d: dev, a, p: T(r[C.pre]).replace('결제', ''), i: T(r[C.inst]), n: C.note >= 0 ? T(r[C.note]) : '', sd: ymd(r[C.ship]), md: T(r[C.model]), ...x });
      used++;
    };
    const won = (v) => `${v < 0 ? '−' : '+'}${Math.abs(v).toLocaleString('ko-KR')}원`, dot = (d) => d.slice(2).replace(/-/g, '.');
    for (let i = hr + 1; i < A.length; i++) {
      const r = A[i]; if (!r || !T(r[0])) continue;
      const code = T(r[C.code]); if (!code) continue;
      const dev = T(r[C.hana]) || T(r[C.kicc]);
      if (isMain && dev) devs.set(dev, code);
      if (tc >= 0) {
        const a = num(r[ma]), pd = ymd(r[md]), hit = !!T(r[tc]) && a != null && cur && pd <= cur;
        const past = SC.filter(([, c]) => num(r[c]) != null);
        for (const [d, c] of past) {
          const v = num(r[c]), same = pd === d && v === a && !hit;
          // 그 뒤에 금액이 바뀐 줄: 지금 적힌 사유·설치여부는 나중 상태라 그때 기준으로 적음
          const full = v <= -285000, later = a != null && pd && (pd > d || hit) ? `이후 ${dot(hit ? cur : pd)} 정산에서 ${won(a)}` : '';
          add(r, code, dev, d, v, same ? {} : { n: [full ? '장비값 전액 차감' : '', later].filter(Boolean).join(' · '), ...(full ? { i: '', f: '' } : {}) });
        }
        if (hit) add(r, code, dev, cur, a, pd < cur ? { s: pd } : {});
        else if (a != null && pd > today) { const s = skipped.get(pd) || { rows: 0, amt: 0, why: '예정(지급 전)' }; s.rows++; s.amt += a; skipped.set(pd, s); }
        else if (a != null && pd && !past.some(([d]) => d >= pd)) add(r, code, dev, pd, a);
        continue;
      }
      for (const [ai, di] of pairs) {
        const a = num(r[ai]), pd = ymd(r[di]);
        if (a == null) continue;
        if (dev) devs.set(dev, code);
        if (!pd) continue;
        if (pd > today) { const s = skipped.get(pd) || { rows: 0, amt: 0, why: '예정(지급 전)' }; s.rows++; s.amt += a; skipped.set(pd, s); continue; }
        add(r, code, dev, pd, a);
      }
    }
    sheets.push({ name: sn, rows: used });
  }
  const months = [...out.values()].sort((a, b) => a.month.localeCompare(b.month)).map((M) => {
    const ags = [...M.agencies.values()];
    return { ...M, agencies: ags, rows: ags.reduce((s, a) => s + a.rows.length, 0), amt: ags.reduce((s, a) => s + a.rows.reduce((t, x) => t + x.a, 0), 0) };
  });
  // 검산: '대리점' 시트(이번 지급일 대리점별 공급가액)와 장비별 합계 비교
  let check = null;
  for (const sn of wb.SheetNames) {
    const A = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: null, raw: true });
    const H = (A[0] || []).map(T), c = H.indexOf('대리점코드'), v = H.indexOf('공급가액'); if (c < 0 || v < 0 || !cur) continue;
    const S = new Map(A.slice(1).filter((r) => r && /^\d{1,5}$/.test(T(r[c])) && num(r[v]) != null).map((r) => [T(r[c]), { name: T(r[H.indexOf('대리점명')]), a: num(r[v]) }]));
    const M = out.get(minus2(cur)), sum = new Map([...(M?.agencies.values() || [])].map((x) => [x.code, { name: x.name, a: x.rows.reduce((t, y) => t + y.a, 0) }]));
    const codes = [...new Set([...S.keys(), ...sum.keys()])];
    check = { pay_date: cur, n: codes.length, diffs: codes.filter((k) => (S.get(k)?.a || 0) !== (sum.get(k)?.a || 0)).map((k) => ({ code: k, name: (S.get(k) || sum.get(k)).name, sheet: S.get(k)?.a || 0, sum: sum.get(k)?.a || 0 })) };
    break;
  }
  return { months, check, devs, skipped: [...skipped].map(([pay_date, s]) => ({ pay_date, ...s })).sort((a, b) => a.pay_date.localeCompare(b.pay_date)), sheets };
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

// 파일 이름의 날짜(…_20261224_…)까지는 '확정'으로 봄 — 지급일 전에 받은 지급차감 파일도 그 지급분은 반영 (12/21 사용자 결정)
export function dedCutoff(fileName, today) {
  const m = String(fileName || '').match(/(20\d{2})(\d{2})(\d{2})/);
  const fd = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  return fd > today ? fd : today;
}

// 대리점별 '지급차감 전체 내역' 엑셀 — 원본 시트·머리글 그대로, 그 대리점 줄만, 파일 안의 모든 지급일(지난·이번·예정) 포함 (12/21 사용자 요청)
//   · 원본 서식 그대로(글꼴·색·테두리·열 너비·숨긴 열·틀 고정·확대 비율·탭 색): 원본 xlsx의 서식 파일을 통째로 쓰고 줄만 골라냄 (12/23 사용자 요청)
//   · 머리글 위 줄은 서식만 두고 글자는 비움(다른 대리점 이름이 적힌 안내 등)
//   · 오른쪽 확인용 칸(전월 비교·변경전/후 대리점 CODE·상호 등)은 다른 대리점 정보가 섞일 수 있어 '정산분' 칸까지만 둠
//   · 원본에 걸린 필터로 숨은 줄은 모두 보이게, 수식은 값으로, 셀 메모는 뺌(다른 대리점 가맹점명이 있음)
//   반환: Map(code → Uint8Array xlsx)
const colNo = (s) => { let n = 0; for (const c of s) n = n * 26 + c.charCodeAt(0) - 64; return n; };
const colNm = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
const unx = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (s, k) => (s.match(new RegExp(`(?:^|\\s)${k}="([^"]*)"`)) || [])[1];
export function splitNaverDed(XLSX, data) {
  const CFB = XLSX.CFB, zip = CFB.read(new Uint8Array(data), { type: 'array' });
  const files = new Map(zip.FullPaths.map((p, i) => [p.replace(/^Root Entry\//, '').replace(/^\//, ''), zip.FileIndex[i]]));
  const text = (p) => { const f = files.get(p); return f ? new TextDecoder().decode(f.content instanceof Uint8Array ? f.content : new Uint8Array(f.content)) : null; };
  const SI = (text('xl/sharedStrings.xml') || '').match(/<si>[\s\S]*?<\/si>|<si\/>/g) || [];
  const siText = (i) => T(unx((SI[i] || '').replace(/<rPh[\s\S]*?<\/rPh>/g, '').replace(/<[^>]*>/g, '')));
  const rels = {}; for (const m of text('xl/_rels/workbook.xml.rels').match(/<Relationship [^>]*>/g)) rels[attr(m, 'Id')] = attr(m, 'Target').replace(/^\/xl\//, '');
  const cellsOf = (row) => row.match(/<c [^>]*\/>|<c [^>]*>[\s\S]*?<\/c>/g) || [];
  const refCol = (c) => colNo(attr(c, 'r').replace(/\d+/g, ''));
  const valOf = (c) => { const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1]; return v == null ? '' : attr(c.slice(0, c.indexOf('>')), 't') === 's' ? siText(+v) : T(unx(v)); };
  const plan = [], codesAll = new Set();
  for (const m of text('xl/workbook.xml').match(/<sheet [^>]*>/g)) {
    const xml = text('xl/' + rels[attr(m, 'r:id')]);
    const s0 = xml.indexOf('<sheetData>') + 11, s1 = xml.indexOf('</sheetData>');
    if (s0 < 11 || s1 < 0) continue;
    const top = []; let H = null, ci = 0, last = 0, total = null; const by = new Map();
    for (let p = xml.indexOf('<row ', s0), n = 0; p >= 0 && p < s1; n++) {
      const gt = xml.indexOf('>', p), self = xml[gt - 1] === '/', end = self ? gt + 1 : xml.indexOf('</row>', gt) + 6;
      const row = xml.slice(p, end); p = xml.indexOf('<row ', end);
      if (!H) {
        top.push(row); if (n > 10) break;
        const cs = cellsOf(row), names = cs.map(valOf), k = names.indexOf('대리점코드');
        if (k < 0) continue;
        H = names; ci = refCol(cs[k]);
        names.forEach((h, i) => { if (/정산분$/.test(h)) last = refCol(cs[i]); });
        if (!last) { let i = 0; while (i + 1 < names.length && names[i + 1]) i++; last = refCol(cs[i]); }
        continue;
      }
      const r = attr(row.slice(0, row.indexOf('>')), 'r'), a = row.indexOf(`<c r="${colNm(ci)}${r}"`); if (a < 0) continue;
      const g = row.indexOf('>', a), c = row[g - 1] === '/' ? '' : valOf(row.slice(a, row.indexOf('</c>', g) + 4));
      if (c === '합계') { total = row; continue; }
      if (!/^\d{1,5}$/.test(c)) continue;
      if (!by.has(c)) by.set(c, []); by.get(c).push(row); codesAll.add(c);
    }
    if (!H) continue;
    const head = xml.slice(0, s0), tail = xml.slice(s1);
    plan.push({ name: attr(m, 'name'), state: attr(m, 'state'), head, tail, top, hr: +attr(top[top.length - 1], 'r'), last, by, total });
  }
  const DOC = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n', NS = 'http://schemas.openxmlformats.org/', enc = new TextEncoder();
  const styles = files.get('xl/styles.xml').content, theme = files.get('xl/theme/theme1.xml')?.content;
  const out = new Map();
  for (const code of [...codesAll].sort((a, b) => a - b)) {
    const sst = [], sIdx = new Map();
    const strNo = (i) => { if (!sIdx.has(i)) { sIdx.set(i, sst.length); sst.push(SI[i]); } return sIdx.get(i); };
    // 줄 하나를 새 줄 번호로 옮김: 정산분 칸까지만, 수식은 값만, 글자는 새 글자표 번호로
    const mv = (row, no, p, { blank = false, sum = null } = {}) => {
      const gt = row.indexOf('>'), at = row.slice(4, row[gt - 1] === '/' ? gt - 1 : gt).replace(/\s(r|spans|hidden|collapsed)="[^"]*"/g, '');
      const cs = cellsOf(row).map((c) => {
        const n = refCol(c); if (n > p.last) return '';
        const h = c.slice(0, c.indexOf('>')), s = attr(h, 's'), t = attr(h, 't'), v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        const o = `<c r="${colNm(n)}${no}"${s ? ` s="${s}"` : ''}`;
        if (blank || v == null) return o + '/>';
        if (sum && t !== 's') return `${o}><f>SUM(${colNm(n)}${sum[0]}:${colNm(n)}${sum[1]})</f><v>${sum[2](n)}</v></c>`;
        return t === 's' ? `${o} t="s"><v>${strNo(+v)}</v></c>` : `${o}${t ? ` t="${t}"` : ''}><v>${v}</v></c>`;
      });
      return `<row r="${no}"${at}>${cs.join('')}</row>`;
    };
    const parts = [['xl/styles.xml', styles]]; if (theme) parts.push(['xl/theme/theme1.xml', theme]);
    const names = [];
    plan.forEach((p, k) => {
      const rows = p.by.get(code) || [], f0 = p.hr + 1, end = p.hr + rows.length, L = colNm(p.last);
      const body = p.top.map((r) => { const no = +attr(r, 'r'); return mv(r, no, p, { blank: no < p.hr }); });
      rows.forEach((r, i) => body.push(mv(r, f0 + i, p)));
      let merge = '';
      if (p.total && rows.length) {
        const val = (n) => rows.reduce((t, r) => t + (Number(valOf(cellsOf(r).find((c) => refCol(c) === n) || '<c >')) || 0), 0);
        body.push(mv(p.total, end + 1, p, { sum: [f0, end, val] }));
        const old = attr(p.total, 'r'), mg = (p.tail.match(/<mergeCell ref="[^"]*"\/>/g) || []).map((x) => attr(x, 'ref')).filter((x) => x.split(':').every((y) => y.replace(/\D/g, '') === old));
        if (mg.length) merge = `<mergeCells count="${mg.length}">${mg.map((x) => `<mergeCell ref="${x.replace(/\d+/g, end + 1)}"/>`).join('')}</mergeCells>`;
      }
      const head = p.head.replace(/<sheetPr[^>]*?filterMode="1"[^>]*?>/, (x) => x.replace(/ filterMode="1"/, ''))
        .replace(/<dimension [^>]*>/, `<dimension ref="A1:${L}${Math.max(end, p.hr) + (merge ? 1 : 0)}"/>`)
        .replace(/ tabSelected="1"/, '').replace(/<sheetView /, k === 0 ? '<sheetView tabSelected="1" ' : '<sheetView ')
        .replace(/topLeftCell="[^"]*"/g, `topLeftCell="A${f0}"`).replace(/<selection [^>]*>/g, '')
        .replace(/<col [^>]*>/g, (x) => { const a = +attr(x, 'min'), b = +attr(x, 'max'); return a > p.last + 2 ? '' : x.replace(/max="\d+"/, `max="${Math.min(b, p.last + 2)}"`); });
      const seen = new Set();
      const cf = rows.length ? (p.tail.match(/<conditionalFormatting [\s\S]*?<\/conditionalFormatting>/g) || []).map((x) => {
        const cols = [...new Set(attr(x.slice(0, x.indexOf('>')), 'sqref').split(' ').map((r) => r.replace(/[\d$]/g, '')))].filter((c) => !seen.has(c) && c.split(':').every((y) => colNo(y) <= p.last));
        cols.forEach((c) => seen.add(c));
        return cols.length && !/<formula>/.test(x) ? x.replace(/sqref="[^"]*"/, `sqref="${cols.map((c) => { const [a, b = a] = c.split(':'); return `${a}${f0}:${b}${end}`; }).join(' ')}"`) : '';
      }).join('') : '';
      const hasF = /<autoFilter/.test(p.tail) && rows.length;
      const margins = (p.tail.match(/<pageMargins [^>]*>/) || [''])[0];
      parts.push([`xl/worksheets/sheet${k + 1}.xml`, `${head}${body.join('')}</sheetData>${hasF ? `<autoFilter ref="A${p.hr}:${L}${end}"/>` : ''}${merge}${cf}${margins}</worksheet>`]);
      names.push({ ...p, ref: hasF ? `$A$${p.hr}:$${L}$${end}` : '' });
    });
    parts.push(['xl/sharedStrings.xml', `${DOC}<sst xmlns="${NS}spreadsheetml/2006/main" uniqueCount="${sst.length}">${sst.join('')}</sst>`]);
    const q = (s) => `'${s.replace(/'/g, "''")}'`, dn = names.map((n, i) => (n.ref ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${q(n.name)}!${n.ref}</definedName>` : '')).join('');
    parts.push(['xl/workbook.xml', `${DOC}<workbook xmlns="${NS}spreadsheetml/2006/main" xmlns:r="${NS}officeDocument/2006/relationships"><bookViews><workbookView xWindow="0" yWindow="0" windowWidth="29040" windowHeight="15720"/></bookViews><sheets>${names.map((n, i) => `<sheet name="${n.name}" sheetId="${i + 1}"${n.state ? ` state="${n.state}"` : ''} r:id="rId${i + 1}"/>`).join('')}</sheets>${dn ? `<definedNames>${dn}</definedNames>` : ''}</workbook>`]);
    const R = `${NS}officeDocument/2006/relationships`, extra = [['styles', 'styles.xml'], ['sharedStrings', 'sharedStrings.xml'], ...(theme ? [['theme', 'theme/theme1.xml']] : [])];
    parts.push(['xl/_rels/workbook.xml.rels', `${DOC}<Relationships xmlns="${NS}package/2006/relationships">${names.map((n, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}${extra.map(([t, f], i) => `<Relationship Id="rId${names.length + i + 1}" Type="${R}/${t}" Target="${f}"/>`).join('')}</Relationships>`]);
    parts.push(['_rels/.rels', `${DOC}<Relationships xmlns="${NS}package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
    const CT = 'application/vnd.openxmlformats-officedocument.';
    parts.unshift(['[Content_Types].xml', `${DOC}<Types xmlns="${NS}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${CT}spreadsheetml.sheet.main+xml"/>${names.map((n, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CT}spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="${CT}spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${CT}spreadsheetml.sharedStrings+xml"/>${theme ? `<Override PartName="/xl/theme/theme1.xml" ContentType="${CT}theme+xml"/>` : ''}</Types>`]);
    const z = CFB.utils.cfb_new({ root: 'R' }); z.FileIndex.splice(1); z.FullPaths.splice(1);
    for (const [p, c] of parts) CFB.utils.cfb_add(z, '/' + p, typeof c === 'string' ? enc.encode(c) : c);
    out.set(code, new Uint8Array(CFB.write(z, { type: 'array', fileType: 'zip', compression: true })));
  }
  return out;
}

export const DED_FILE = (code) => `${code}/settle/naver-ded.xlsx`;
export async function uploadDedSplit(sb, files, { onStep = () => {}, bucket = 'agency-files' } = {}) {
  const jobs = [...files]; let i = 0, ok = 0; const bad = [];
  const work = async () => {
    while (i < jobs.length) {
      const [code, buf] = jobs[i++];
      // 저장소에 '고치기' 권한이 없어(덮어쓰기 불가) 지우고 새로 올림
      await sb.storage.from(bucket).remove([DED_FILE(code)]);
      const { error } = await sb.storage.from(bucket).upload(DED_FILE(code), new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), { cacheControl: '60', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      if (error) bad.push(`${code}: ${error.message}`); else ok++;
      if ((ok + bad.length) % 20 === 0) onStep(`대리점별 엑셀 ${ok + bad.length}/${jobs.length}`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  return { ok, bad };
}
