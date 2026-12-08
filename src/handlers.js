/**
 * 財會系統 API（Vercel Functions 與本機 server.js 共用）
 * 每個 handler 收 { method, query, body, headers }，回傳 { status, data, headers? }
 */
const db = require('./db');
const A = require('./auth');
const SCHEMA = require('./schema');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const ok = (data) => ({ status: 200, data });
const need = (method, allowed) => { if (!allowed.includes(method)) throw new HttpError(405, `不支援 ${method}`); };

function requireUser(headers) {
  const u = A.currentUser(headers);
  if (!u) throw new HttpError(401, '請先由產險系統登入');
  return u;
}

/** 日期：民國 7 碼或 YYYY-MM-DD */
function isoDate(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{7}$/.test(s)) return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}-${s.slice(5, 7)}`;
  return null;
}
function range(src, maxDays = 92) {
  const from = isoDate(src.from);
  const to = isoDate(src.to || src.from);
  if (!from || !to) throw new HttpError(400, '請輸入正確的日期區間（民國年月日 7 碼）');
  if (from > to) throw new HttpError(400, '起日不可大於迄日');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > maxDays) throw new HttpError(400, `日期區間最多 ${maxDays} 天`);
  return [from, to];
}
/** 月份：民國 5 碼（11512）或 YYYY-MM */
function period(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{5}$/.test(s)) return `${Number(s.slice(0, 3)) + 1911}-${s.slice(3, 5)}`;
  throw new HttpError(400, '月份請輸入民國年月 5 碼，例 11512');
}
/** 登錄付款欄位檢查 */
function payInput(b) {
  const t = (v, n) => String(v ?? '').trim().slice(0, n);
  const p = {
    iclose: t(b.iclose, 20), payee_name: t(b.payee_name, 60), payee_id: t(b.payee_id, 12).toUpperCase(),
    pay_cond: t(b.pay_cond, 1), payee_bank: t(b.payee_bank, 7), payee_account: t(b.payee_account, 20).replace(/[\s-]/g, ''),
    check_no: t(b.check_no, 20), amount: Number(b.amount), memo: t(b.memo, 100), pay_date: null,
  };
  if (!p.iclose) throw new HttpError(400, '缺少賠款號碼');
  if (!p.payee_name) throw new HttpError(400, '請輸入受款人');
  if (!['1', '2', '3'].includes(p.pay_cond)) throw new HttpError(400, '付款方式請選 現金／開票／匯款');
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw new HttpError(400, '付款金額需為正整數');
  if (p.pay_cond === '3') {
    if (!/^\d{3,7}$/.test(p.payee_bank)) throw new HttpError(400, '匯款請輸入受款銀行代碼（3～7 碼數字）');
    if (!/^\d{6,16}$/.test(p.payee_account)) throw new HttpError(400, '匯款請輸入受款帳號（6～16 碼數字）');
  } else {
    p.payee_bank = ''; p.payee_account = '';
  }
  if (p.pay_cond !== '2') p.check_no = '';
  if (b.pay_date) {
    p.pay_date = isoDate(b.pay_date);
    if (!p.pay_date) throw new HttpError(400, '預定付款日格式錯誤（民國 7 碼）');
  }
  return p;
}

/** 佣金率草稿內容檢查；比率畫面輸入 %（15 = 15%） */
function rateRows(list) {
  if (!Array.isArray(list)) throw new HttpError(400, '缺少佣金率內容');
  if (list.length > 300) throw new HttpError(400, '佣金率最多 300 筆');
  return list.map((r, i) => {
    const n = i + 1;
    const agent = String(r.agent_type || '');
    if (!['E', 'B'].includes(agent)) throw new HttpError(400, `第 ${n} 筆：身分別請選 公司業代／保經`);
    const ibroker = agent === 'B' ? String(r.ibroker || '').trim().toUpperCase() : '';
    if (!/^[A-Z0-9]{0,10}$/.test(ibroker)) throw new HttpError(400, `第 ${n} 筆：保經代號格式錯誤`);
    const prefix = String(r.prefix || '').trim().toUpperCase();
    if (!/^[A-Z]{2,4}$/.test(prefix)) throw new HttpError(400, `第 ${n} 筆：請選險種`);
    const calc = String(r.calc || '');
    if (!['R', 'F'].includes(calc)) throw new HttpError(400, `第 ${n} 筆：計算方式請選 比率／定額`);
    const pct = Number(r.rate_pct);
    const fixed = Number(r.fixed_amt);
    if (calc === 'R' && !(Number.isFinite(pct) && pct >= 0 && pct <= 100)) throw new HttpError(400, `第 ${n} 筆：佣金率需在 0～100% 之間`);
    if (calc === 'R' && Math.round(pct * 100) !== pct * 100) throw new HttpError(400, `第 ${n} 筆：佣金率最多 2 位小數`);
    if (calc === 'F' && !(Number.isInteger(fixed) && fixed >= 0 && fixed <= 99999999)) throw new HttpError(400, `第 ${n} 筆：定額需為 0 以上的整數`);
    return { agent_type: agent, ibroker, prefix, calc, rate: calc === 'R' ? Math.round(pct * 100) / 10000 : 0, fixed_amt: calc === 'F' ? fixed : 0 };
  });
}

const strip = (vs) => vs.map(({ ledgerIds, bankTxns, ...v }) => ({ ...v, doc_count: ledgerIds.length }));

const handlers = {
  /**
   * 登入 /api/auth
   * POST { action:'sso', token }  選單憑證換本系統登入
   * GET  ?me=1                    目前登入者（未登入 401，附產險系統登入網址）
   * POST { action:'logout' }
   */
  async auth({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    if (method === 'GET') {
      const u = A.currentUser(headers);
      if (!u) return { status: 401, data: { error: '請先由產險系統登入', login: `${A.PORTAL_URL}/login?next=/menu` } };
      return ok({ type: u.t, code: u.c, name: u.n, menu: `${A.PORTAL_URL}/menu` });
    }
    if (body.action === 'logout') return { status: 200, data: { ok: true }, headers: { 'Set-Cookie': A.clearCookie(headers) } };
    if (body.action !== 'sso') throw new HttpError(400, '不支援的動作');
    const r = await A.verifyPortalToken(String(body.token || '').slice(0, 600));
    if (r.error) return { status: 401, data: { error: r.error, login: `${A.PORTAL_URL}/login?next=/menu` } };
    return { status: 200, data: { ok: true }, headers: { 'Set-Cookie': A.sessionCookie(r.user, headers) } };
  },

  /**
   * 財會作業 /api/acct?op=…
   * GET  preview&from&to         傳票開立預覽（不寫入）
   * GET  vouchers&from&to[&status]  傳票清單
   * GET  voucher&no              傳票內容
   * GET  periods                 會計期間（各月傳票張數、是否已結帳）
   * GET  trial&period[&unposted=1]  科目餘額表／試算表
   * GET  sub&kind=AR|AP&asof     子帳（應收保費依保單＋帳齡／應付賠款依賠款號碼）
   * GET  ledger[&kw&frcvpay&ftype] / ledger&id   帳款檔
   * GET  suspense|bank|claims&from&to            暫收保費、銀行存款明細、理賠帳款
   * POST { op:'create', from, to }               傳票開立
   * POST { op:'post', nos } | { op:'post', from, to }  過帳
   * POST { op:'void', no, reason }               作廢（未過帳）
   * POST { op:'reverse', no, reason }            沖正（已過帳，開今天的沖正傳票）
   * POST { op:'close', period }                  月結
   * ── 理賠付款 ──
   * GET  payable[&kw]                            待付賠款（結案傳票已過帳、尚有未付金額）
   * GET  payments&from&to[&status]               付款單（依付款日）
   * POST { op:'payreg', iclose, payee_name, payee_id, pay_cond, payee_bank, payee_account, check_no, amount, pay_date, memo }
   * POST { op:'paycfm', ids, pay_date, check_nos:{id:支票號碼} }   確認付款（立銀行存款支出）
   * POST { op:'paycancel', id, reason }          取消付款（未開支出傳票者）
   * ── 佣金 ──
   * GET  rates                                   佣金率版本＋內容
   * GET  commits&from&to[&agent&fstatus&kw]      佣金帳款（依出單日）
   * POST { op:'ratenew', copy_from, eff_date, note }    複製成新版本（草稿）
   * POST { op:'ratesave', ver_id, eff_date, note, rows:[{agent_type, ibroker, prefix, calc, rate_pct, fixed_amt}] }
   * POST { op:'rateon'|'rateoff'|'ratedel', ver_id }    生效／停用（生效日未到）／刪除（草稿）
   */
  async acct({ method, query, body, headers }) {
    need(method, ['GET', 'POST']);
    const user = requireUser(headers);
    if (method === 'POST') {
      switch (body.op) {
        case 'create': {
          const [from, to] = range(body);
          const r = await db.createVouchers(from, to, user.c);
          return ok({ ok: true, from, to, created: strip(r.vouchers), skipped: r.skipped });
        }
        case 'post': {
          if (Array.isArray(body.nos) && body.nos.length) return ok(await db.postVouchers({ nos: body.nos.map(String).slice(0, 500) }, user.c));
          const [from, to] = range(body, 366);
          return ok(await db.postVouchers({ from, to }, user.c));
        }
        case 'void':
          if (!body.no) throw new HttpError(400, '缺少傳票號碼');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入作廢原因');
          return ok(await db.voidVoucher(String(body.no), body.reason, user.c));
        case 'reverse':
          if (!body.no) throw new HttpError(400, '缺少傳票號碼');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入沖正原因');
          return ok(await db.reverseVoucher(String(body.no), body.reason, user.c));
        case 'close':
          return ok(await db.closePeriod(period(body.period), user.c));
        case 'payreg':
          return ok(await db.createPayment(payInput(body), user.c));
        case 'paycfm': {
          const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(Number).filter((n) => n > 0).slice(0, 300);
          if (!ids.length) throw new HttpError(400, '請選擇付款單');
          const day = body.pay_date ? isoDate(body.pay_date) : null;
          if (body.pay_date && !day) throw new HttpError(400, '付款日格式錯誤（民國 7 碼）');
          const checkNos = {};
          for (const [k, v] of Object.entries(body.check_nos || {})) checkNos[Number(k)] = String(v).trim().slice(0, 20);
          return ok(await db.confirmPayments(ids, day, checkNos, user.c));
        }
        case 'ratenew': {
          const eff = isoDate(body.eff_date);
          if (!eff) throw new HttpError(400, '請輸入生效日（民國 7 碼）');
          return ok(await db.createRateVer(Number(body.copy_from) || null, eff, String(body.note || '').slice(0, 100), user.c));
        }
        case 'ratesave': {
          if (!Number(body.ver_id)) throw new HttpError(400, '缺少版本');
          const eff = body.eff_date ? isoDate(body.eff_date) : null;
          if (body.eff_date && !eff) throw new HttpError(400, '生效日格式錯誤（民國 7 碼）');
          return ok(await db.saveRateVer(Number(body.ver_id), { effDate: eff, note: body.note == null ? null : String(body.note).slice(0, 100), rows: rateRows(body.rows) }));
        }
        case 'rateon': return ok(await db.activateRateVer(Number(body.ver_id), user.c));
        case 'rateoff': return ok(await db.deactivateRateVer(Number(body.ver_id)));
        case 'ratedel': return ok(await db.deleteRateVer(Number(body.ver_id)));
        case 'paycancel':
          if (!Number(body.id)) throw new HttpError(400, '缺少付款單');
          if (!String(body.reason || '').trim()) throw new HttpError(400, '請輸入取消原因');
          return ok(await db.cancelPayment(Number(body.id), body.reason, user.c));
        default:
          throw new HttpError(400, '不支援的動作');
      }
    }
    switch (query.op) {
      case 'preview': {
        const [from, to] = range(query);
        const r = await db.previewVouchers(from, to);
        return ok({ from, to, vouchers: strip(r.vouchers), skipped: r.skipped });
      }
      case 'vouchers': {
        const [from, to] = range(query, 366);
        return ok(await db.listVouchers(from, to, query.status));
      }
      case 'voucher': {
        const v = await db.getVoucher(String(query.no || ''));
        if (!v) throw new HttpError(404, '查無此傳票');
        return ok(v);
      }
      case 'periods': return ok(await db.listPeriods());
      case 'trial': return ok(await db.trialBalance(period(query.period), query.unposted === '1'));
      case 'sub': {
        const kind = query.kind === 'AP' ? 'AP' : 'AR';
        const asof = isoDate(query.asof) || db.taipeiToday();
        return ok(await db.subledger(kind, asof));
      }
      case 'ledger': {
        if (query.id) {
          const r = await db.getLedger(query.id);
          if (!r) throw new HttpError(404, '查無此帳款');
          return ok(r);
        }
        return ok(await db.listLedger({ kw: String(query.kw || '').trim(), frcvpay: query.frcvpay || '', ftype: query.ftype || '' }));
      }
      case 'suspense': { const [f, t] = range(query, 366); return ok(await db.listSuspense(f, t)); }
      case 'bank': { const [f, t] = range(query, 366); return ok(await db.listBankTxn(f, t)); }
      case 'claims': { const [f, t] = range(query, 366); return ok(await db.listClaims(f, t)); }
      case 'rates': return ok(await db.listRateVers());
      case 'commits': {
        const [from, to] = range(query, 366);
        return ok(await db.listCommits({ from, to, agent: ['E', 'B'].includes(query.agent) ? query.agent : '',
          fstatus: ['N', 'R', 'S', 'P'].includes(query.fstatus) ? query.fstatus : '', kw: String(query.kw || '').trim().slice(0, 20) }));
      }
      case 'payable': return ok(await db.listPayable(String(query.kw || '').trim().slice(0, 20)));
      case 'payments': { const [f, t] = range(query, 366); return ok(await db.listPayments(f, t, query.status)); }
      default: throw new HttpError(400, '不支援的查詢');
    }
  },

  /** 建立財會新增的資料表／欄位（可重複執行；既有資料表由住火系統 /api/init 建立） */
  async init() {
    await db.getPool().query(SCHEMA);
    return ok({ ok: true, message: '財會資料表已更新' });
  },
};

async function run(name, { method, query = {}, body = {}, headers = {} }) {
  try {
    const h = handlers[name];
    if (!h) throw new HttpError(404, 'API not found');
    return await h({ method, query, body: body || {}, headers: headers || {} });
  } catch (e) {
    if (e.status) return { status: e.status, data: { error: e.message } };
    console.error(e);
    return { status: 500, data: { error: e.code ? `資料庫錯誤：${e.message}` : (e.message || '系統錯誤') } };
  }
}

function vercel(name) {
  return async (req, res) => {
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const r = await run(name, { method: req.method, query: req.query || {}, body, headers: req.headers || {} });
    res.setHeader('Cache-Control', 'no-store');
    for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
    res.status(r.status).json(r.data);
  };
}

module.exports = { run, vercel, handlers };
