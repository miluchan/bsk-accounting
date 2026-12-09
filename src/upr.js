/**
 * 未滿期保費準備、強制險特別準備（月底計算；純函式，方便測試）
 *
 * 未滿期保費準備（總額、簽單保費基礎、逐張按日）
 *   - 只算月底以前簽單（出單日／批改日 ≦ 月底）的帳款：原保單＋批單
 *   - 原保單：保費 × 未到期天數 ÷ 保險期間天數（始期在月底之後 → 全額）
 *   - 批改加減費：批單保費 × 未到期天數 ÷（終期 − 批改生效日）
 *   - 月底以前已退保／註銷的保單 → 0（退費以外保留的保費視為已賺）
 *   未到期天數＝終期 − 月底；保險期間天數＝終期 − 始期
 *
 * 強制險特別準備（簡化：以純保費為基礎；正式計算表由費率擬訂專業機構訂定，請精算人員確認）
 *   純保費＝強制險保費 − 業務費用與健全本保險之費用（refund_param.deduct_amt，每張）；批單保費全部視為純保費
 *   本月滿期純保費＝本月簽單純保費＋上月底未滿期純保費 − 本月底未滿期純保費
 *   本月特別準備淨變動＝本月滿期純保費 − 本月強制險已發生賠款（已決，未決賠款模組完成後加入）
 */

const DAY = 86400000;
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** 月底日期 YYYY-MM-DD */
function monthEnd(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function prevPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/** 未到期比例 */
function unexpiredRatio(start, end, asof) {
  if (!start || !end) return 0;
  if (asof < start) return 1;
  if (asof >= end) return 0;
  const total = days(start, end);
  return total > 0 ? days(asof, end) / total : 0;
}

/**
 * rows：帳款檔 [{ id, ipolicy1, ftype, mprem_nt, dplyend, dbegin, dend, eff_date（批改生效日）}]
 * terms：{ ipolicy1: 退保／註銷簽單日 }
 * deduct：{ prefix: 每張扣除額 }（強制險純保費用）
 * 回傳 { byPrefix: { PF: { policies, premium, upr, pure, upr_pure } }, policies: [{ ipolicy1, prefix, premium, upr, upr_pure }] }
 */
function computeUpr(rows, terms, asof, deduct = {}) {
  const pol = new Map();
  for (const r of rows) {
    if (!r.dplyend || r.dplyend > asof) continue;
    const no = String(r.ipolicy1).trim();
    const prefix = no.slice(0, 2);
    const prem = Math.round(Number(r.mprem_nt) || 0);
    const ftype = String(r.ftype || 'P').trim();
    const p = pol.get(no) || { ipolicy1: no, prefix, premium: 0, upr: 0, pure: 0, upr_pure: 0, dbegin: r.dbegin, dend: r.dend, terminated: false };
    const term = terms[no];
    if (term && term <= asof) p.terminated = true;
    const start = ftype === 'P' ? r.dbegin : (r.eff_date || r.dplyend);
    const ratio = unexpiredRatio(start, r.dend, asof);
    const purePrem = ftype === 'P' && deduct[prefix] ? Math.max(0, prem - Number(deduct[prefix])) : prem;
    p.premium += prem;
    p.pure += purePrem;
    p.upr += prem * ratio;
    p.upr_pure += purePrem * ratio;
    pol.set(no, p);
  }
  const policies = [];
  const byPrefix = {};
  for (const p of pol.values()) {
    const upr = p.terminated ? 0 : Math.max(0, Math.round(p.upr));
    const uprPure = p.terminated ? 0 : Math.max(0, Math.round(p.upr_pure * 100) / 100);
    policies.push({ ipolicy1: p.ipolicy1, prefix: p.prefix, dbegin: p.dbegin, dend: p.dend, premium: p.premium, upr, upr_pure: uprPure, terminated: p.terminated });
    const b = byPrefix[p.prefix] || (byPrefix[p.prefix] = { policies: 0, premium: 0, upr: 0, upr_pure: 0 });
    b.policies += 1;
    b.premium += p.premium;
    b.upr += upr;
    b.upr_pure = Math.round((b.upr_pure + uprPure) * 100) / 100;
  }
  policies.sort((a, b) => a.ipolicy1.localeCompare(b.ipolicy1));
  return { byPrefix, policies };
}

/** 本月簽單純保費（強制險） */
function writtenPure(rows, from, to, prefix, deduct) {
  let t = 0;
  for (const r of rows) {
    const no = String(r.ipolicy1).trim();
    if (!no.startsWith(prefix) || !r.dplyend || r.dplyend < from || r.dplyend > to) continue;
    const prem = Math.round(Number(r.mprem_nt) || 0);
    t += String(r.ftype || 'P').trim() === 'P' && deduct ? Math.max(0, prem - deduct) : prem;
  }
  return Math.round(t * 100) / 100;
}

module.exports = { monthEnd, prevPeriod, unexpiredRatio, computeUpr, writtenPure, days };
