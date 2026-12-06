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
